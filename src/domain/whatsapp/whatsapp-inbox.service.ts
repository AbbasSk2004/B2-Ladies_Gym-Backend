import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../core/prisma/prisma.service";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { IdentityService } from "../identity/identity.service";
import { WhatsAppConnectionService } from "./whatsapp-connection.service";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";
import { SchedulerSyncService } from "../automation/scheduler-sync.service";
import type {
  WhatsAppEventAcceptor,
  WhatsAppWebhookEvent,
} from "./whatsapp-events";
import { isRecord } from "./whatsapp-graph";
import { parseBusinessAppEchoes } from "./whatsapp-conversations.service";
import {
  applyWhatsAppContactChange,
  parseWhatsAppContactChanges,
  type WhatsAppContactRecord,
} from "./whatsapp-contact-sync";

/** The whole signed envelope commits before the HTTP request is acknowledged. */
@Injectable()
export class WhatsAppInboxService implements WhatsAppEventAcceptor {
  private readonly logger = new Logger(WhatsAppInboxService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityService,
    private readonly connection: WhatsAppConnectionService,
    private readonly messaging: WhatsAppMessagingService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly scheduler?: SchedulerSyncService,
  ) {}

  async accept(events: readonly WhatsAppWebhookEvent[]): Promise<void> {
    await this.prisma.runInTransaction(async (tx) => {
      for (const event of events) {
        const eventType =
          event.kind === "change"
            ? String(event.payload.field)
            : event.kind === "status"
              ? "message-status"
              : "messages";
        await tx.execute(
          this.prisma.raw.sql`
          INSERT INTO whatsapp_inbox(id,event_key,kind,event_type,business_account_id,phone_number_id,occurred_at,payload)
          VALUES (${randomUUID()}::uuid,${event.eventKey},${event.kind},${eventType},${event.businessAccountId},NULLIF(${event.phoneNumberId ?? ""},''),NULLIF(${event.occurredAt ?? ""},''),${JSON.stringify(event.payload)}::jsonb)
          ON CONFLICT(event_key) DO NOTHING
        `
            .affectedCount()
            .build(),
        );
      }
    });
    // Every signed event kind is eligible for immediate processing after commit.
    this.scheduler?.signal();
    // The bounded drain also covers contact/history changes without a cron worker.
    const eventKeys = events.map((event) => event.eventKey);
    if (eventKeys.length) {
      try {
        const { waitUntil } = await import("@prisma/compute");
        const drain = this.processPending({
          eventKeys,
          maxEvents: 50,
          deadlineAt: Date.now() + 15_000,
        })
          .then(() => this.messaging.signalPending())
          .catch(() => {
            this.logger.error(
              "WhatsApp accepted-event drain failed; durable events remain retryable",
            );
          });
        waitUntil(drain, { signal: AbortSignal.timeout(60_000) });
      } catch {
        // Acceptance already committed. A drain failure must not reject durable delivery.
        this.logger.error(
          "WhatsApp accepted-event drain unavailable; durable events remain retryable",
        );
      }
    }
  }

  async processPending(
    options: {
      eventKeys?: readonly string[];
      maxEvents?: number;
      deadlineAt?: number;
    } = {},
  ): Promise<void> {
    try {
      await this.drainPending(options);
    } finally {
      this.scheduler?.signal();
    }
  }

  private async drainPending(options: {
    eventKeys?: readonly string[];
    maxEvents?: number;
    deadlineAt?: number;
  }): Promise<void> {
    // One at a time keeps live status transitions ordered; per-row claims also
    // make a second worker and recovery after a crash safe.
    const maximum = Math.min(50, Math.max(0, options.maxEvents ?? 50));
    if (options.eventKeys?.length === 0) return;
    for (let count = 0; count < maximum; count++) {
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
        break;
      const claim = randomUUID();
      const [event] = await this.prisma.runtime().query(
        this.prisma.raw.sql`
        UPDATE whatsapp_inbox SET status='PROCESSING',claim_token=${claim}::uuid,
          locked_until=now()+interval '2 minutes',attempts=attempts+1
        WHERE id=(SELECT id FROM whatsapp_inbox
          WHERE ((status='PENDING' AND next_attempt_at<=now()) OR (status='PROCESSING' AND locked_until<now()))
            AND (${options.eventKeys === undefined}::boolean OR event_key IN (SELECT jsonb_array_elements_text(${JSON.stringify(options.eventKeys ?? [])}::jsonb)))
          ORDER BY received_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id,event_key,kind,event_type,business_account_id,phone_number_id,occurred_at,payload,attempts
      `
          .returnsRow({
            id: "pg/uuid@1",
            event_key: "pg/text@1",
            kind: "pg/text@1",
            event_type: "pg/text@1",
            business_account_id: "pg/text@1",
            phone_number_id: "pg/text@1",
            occurred_at: "pg/text@1",
            payload: "pg/jsonb@1",
            attempts: "pg/int4@1",
          })
          .build(),
      );
      if (!event) break;
      try {
        const [account] = await this.prisma.runtime().query(
          this.prisma.raw.sql`
          SELECT business_account_id,phone_number_id,display_phone FROM whatsapp_connections WHERE id='primary'
        `
            .returnsRow({
              business_account_id: "pg/text@1",
              phone_number_id: "pg/text@1",
              display_phone: "pg/text@1",
            })
            .build(),
        );
        let matches =
          account?.business_account_id === event.business_account_id &&
          (!event.phone_number_id ||
            account.phone_number_id === event.phone_number_id);
        let diagnostic: string | null = null;
        if (
          matches &&
          ["history", "smb_app_state_sync", "smb_message_echoes"].includes(
            event.event_type,
          ) &&
          (!event.phone_number_id ||
            !isRecord(event.payload) ||
            !isRecord(event.payload.value) ||
            event.payload.value.messaging_product !== "whatsapp")
        ) {
          matches = false;
          diagnostic = "INVALID_COEXISTENCE_METADATA";
        }
        // Retain events for any other subscribed WABA, without allowing them
        // to change this gym's identity or connection state.
        if (matches && isRecord(event.payload)) {
          if (event.kind === "message") {
            const message = event.payload;
            const age = Date.now() / 1000 - Number(event.occurred_at);
            if (
              event.phone_number_id === account?.phone_number_id &&
              (!this.config.whatsapp.phoneNumberId ||
                event.phone_number_id === this.config.whatsapp.phoneNumberId) &&
              (!this.config.whatsapp.businessAccountId ||
                event.business_account_id ===
                  this.config.whatsapp.businessAccountId) &&
              age >= -300 &&
              age < 24 * 60 * 60 &&
              message.type === "text" &&
              typeof message.from === "string" &&
              isRecord(message.text) &&
              typeof message.text.body === "string"
            ) {
              const sender = message.from;
              await this.identity.completeWhatsAppSignup(
                sender,
                message.text.body,
                (tx) =>
                  this.messaging.enqueueReply(
                    sender,
                    event.event_key,
                    "Your B2 Ladies Gym signup is verified. You can return to the portal.",
                    String(event.occurred_at),
                    tx,
                  ),
              );
            }
          } else if (event.kind === "status") {
            await this.messaging.applyStatus(event.payload);
          } else if (
            typeof event.payload.field === "string" &&
            isRecord(event.payload.value)
          ) {
            // Historical batches, staff echoes and contact sync never enter
            // member verification. Their immutable events remain the archive.
            if (event.payload.field === "smb_app_state_sync") {
              await this.processContacts(event, claim, event.payload.value);
              continue;
            }
            if (event.payload.field === "smb_message_echoes") {
              const digested = parseBusinessAppEchoes(
                event.payload.value,
                String(account?.display_phone).replace(/[^0-9]/g, ""),
              );
              if (digested.invalid) diagnostic = "INVALID_ECHO_ITEMS";
            }
            await this.connection.processChange(
              event.payload.field,
              event.payload.value,
            );
          }
        }
        await this.prisma.runtime().execute(
          this.prisma.raw.sql`
          UPDATE whatsapp_inbox SET status=${matches ? "PROCESSED" : "IGNORED"},processed_at=now(),locked_until=NULL,claim_token=NULL,last_error=NULLIF(${diagnostic ?? ""},'')
          WHERE id=${event.id}::uuid AND claim_token=${claim}::uuid
        `
            .affectedCount()
            .build(),
        );
      } catch {
        // Provider errors and database exceptions may embed PII; store only a
        // fixed diagnostic. The original durable payload remains retryable.
        await this.prisma.runtime().execute(
          this.prisma.raw.sql`
          UPDATE whatsapp_inbox SET status=${event.attempts >= 8 ? "FAILED" : "PENDING"},locked_until=NULL,claim_token=NULL,
            last_error='PROCESSING_FAILED',next_attempt_at=now()+make_interval(secs=>${Math.min(3600, 30 * 2 ** event.attempts)})
          WHERE id=${event.id}::uuid AND claim_token=${claim}::uuid
        `
            .affectedCount()
            .build(),
        );
      }
    }
  }

  private async processContacts(
    event: {
      id: string;
      business_account_id: string;
      phone_number_id: string | null;
    },
    claim: string,
    value: Record<string, unknown>,
  ): Promise<void> {
    const phoneNumberId = event.phone_number_id;
    if (!phoneNumberId) throw new Error("Missing contact scope");
    const batch = parseWhatsAppContactChanges(value);
    await this.prisma.runInTransaction(async (tx) => {
      // Lock the claimed archive before touching its projection. A worker
      // whose lease was reclaimed cannot write or finalize another claim.
      const [owned] = await tx.query(
        this.prisma.raw.sql`
        SELECT id FROM whatsapp_inbox WHERE id=${event.id}::uuid
          AND status='PROCESSING' AND claim_token=${claim}::uuid
          AND locked_until>now() FOR UPDATE
      `
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
      if (!owned) return;
      // The existing single primary connection serializes contact batches,
      // including first inserts. Ordering stays entirely in the pure reducer;
      // SQL never races two snapshots or implements competing tie rules.
      const [account] = await tx.query(
        this.prisma.raw.sql`
        SELECT business_account_id,phone_number_id FROM whatsapp_connections
        WHERE id='primary' FOR UPDATE
      `
          .returnsRow({
            business_account_id: "pg/text@1",
            phone_number_id: "pg/text@1",
          })
          .build(),
      );
      const matches =
        account?.business_account_id === event.business_account_id &&
        account.phone_number_id === phoneNumberId;
      if (matches) {
        for (const change of batch.changes) {
          const [row] = await tx.query(
            this.prisma.raw.sql`
            SELECT display_name,event_timestamp::text AS timestamp,last_event_key,removed
            FROM whatsapp_contacts WHERE business_account_id=${event.business_account_id}
              AND phone_number_id=${phoneNumberId} AND contact_id=${change.contactId}
            FOR UPDATE
          `
              .returnsRow({
                display_name: "pg/text@1",
                timestamp: "pg/text@1",
                last_event_key: "pg/text@1",
                removed: "pg/bool@1",
              })
              .build(),
          );
          const current: WhatsAppContactRecord | null = row
            ? {
                contactId: change.contactId,
                phone: change.phone,
                action: row.removed ? "remove" : "add",
                displayName: row.display_name,
                timestamp: row.timestamp,
                eventKey: row.last_event_key,
                removed: row.removed,
              }
            : null;
          const next = applyWhatsAppContactChange(current, change);
          if (next === current) continue;
          await tx.execute(
            this.prisma.raw.sql`
            INSERT INTO whatsapp_contacts(business_account_id,phone_number_id,contact_id,display_name,event_timestamp,last_event_key,removed)
            VALUES (${event.business_account_id},${phoneNumberId},${next.contactId},NULLIF(${next.displayName ?? ""},''),${next.timestamp}::bigint,${next.eventKey},${next.removed})
            ON CONFLICT(business_account_id,phone_number_id,contact_id) DO UPDATE SET
              display_name=EXCLUDED.display_name,event_timestamp=EXCLUDED.event_timestamp,
              last_event_key=EXCLUDED.last_event_key,removed=EXCLUDED.removed
          `
              .affectedCount()
              .build(),
          );
        }
        await this.connection.processChange("smb_app_state_sync", value, tx);
      }
      await tx.execute(
        this.prisma.raw.sql`
        UPDATE whatsapp_inbox SET status=${matches ? "PROCESSED" : "IGNORED"},processed_at=now(),
          locked_until=NULL,claim_token=NULL,last_error=NULLIF(${matches && batch.invalid ? "INVALID_CONTACT_ITEMS" : ""},'')
        WHERE id=${event.id}::uuid AND claim_token=${claim}::uuid
      `
          .affectedCount()
          .build(),
      );
    });
  }
}
