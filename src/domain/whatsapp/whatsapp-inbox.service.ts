import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../core/prisma/prisma.service";
import { IdentityService } from "../identity/identity.service";
import { WhatsAppConnectionService } from "./whatsapp-connection.service";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";
import type {
  WhatsAppEventAcceptor,
  WhatsAppWebhookEvent,
} from "./whatsapp-events";
import { isRecord } from "./whatsapp-graph";
import { parseBusinessAppEchoes } from "./whatsapp-conversations.service";

/** The whole signed envelope commits before the HTTP request is acknowledged. */
@Injectable()
export class WhatsAppInboxService implements WhatsAppEventAcceptor {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityService,
    private readonly connection: WhatsAppConnectionService,
    private readonly messaging: WhatsAppMessagingService,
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
  }

  async processPending(): Promise<void> {
    // One at a time keeps live status transitions ordered; per-row claims also
    // make a second worker and recovery after a crash safe.
    for (let count = 0; count < 50; count++) {
      const claim = randomUUID();
      const [event] = await this.prisma.runtime().query(
        this.prisma.raw.sql`
        UPDATE whatsapp_inbox SET status='PROCESSING',claim_token=${claim}::uuid,
          locked_until=now()+interval '2 minutes',attempts=attempts+1
        WHERE id=(SELECT id FROM whatsapp_inbox
          WHERE (status='PENDING' AND next_attempt_at<=now()) OR (status='PROCESSING' AND locked_until<now())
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

  async cleanupPendingSignups(): Promise<void> {
    await this.prisma.runtime().execute(
      this.prisma.raw.sql`
      DELETE FROM pending_signups WHERE expires_at < now()-interval '7 days'
    `
        .affectedCount()
        .build(),
    );
    await this.prisma.runtime().execute(
      this.prisma.raw.sql`
      DELETE FROM whatsapp_signup_attempts WHERE expires_at < now()-interval '7 days'
    `
        .affectedCount()
        .build(),
    );
  }
}
