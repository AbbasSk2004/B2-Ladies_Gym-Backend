import { Inject, Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { PrismaService } from "../../core/prisma/prisma.service";
import type { TxContext } from "../../core/prisma/db";
import { normalizePhone } from "../../core/util/normalize";
import { AutomationService } from "../automation/automation.service";
import {
  isWhatsAppBirthdayEligible,
  isWhatsAppReminderEligible,
} from "../memberships/membership-whatsapp";
import { WhatsAppConnectionService } from "./whatsapp-connection.service";
import {
  isRecord,
  WhatsAppGraphClient,
  WhatsAppGraphError,
} from "./whatsapp-graph";

export interface EnqueueWhatsAppMessage {
  dedupeKey: string;
  memberId: string;
  kind: "birthday" | "membership-expiry";
  recipient: string;
  templateName: string;
  parameters: string[];
  subscriptionId?: string;
  expectedExpiry?: string;
}

/** This integration supports plain text BODY parameters, in their approved order. */
export function isUsableWhatsAppTemplate(
  template: Record<string, unknown>,
  name: string,
  language: string,
  count: number,
): boolean {
  if (
    template.name !== name ||
    template.language !== language ||
    template.status !== "APPROVED" ||
    !Array.isArray(template.components)
  )
    return false;
  let bodyFound = false;
  for (const component of template.components) {
    if (!isRecord(component)) return false;
    if (component.type === "BODY") {
      if (typeof component.text !== "string") return false;
      bodyFound = true;
      const parameters = [...component.text.matchAll(/\{\{([^}]+)\}\}/g)].map(
        (match) => match[1]!.trim(),
      );
      const unique = [...new Set(parameters)];
      if (
        unique.length !== count ||
        unique.some((parameter, index) => parameter !== String(index + 1))
      )
        return false;
    } else if (component.type === "HEADER") {
      if (
        component.format !== "TEXT" ||
        (typeof component.text === "string" && /\{\{/.test(component.text))
      )
        return false;
    } else if (component.type === "BUTTONS") {
      if (
        !Array.isArray(component.buttons) ||
        component.buttons.some(
          (button) =>
            !isRecord(button) || /\{\{/.test(String(button.url ?? "")),
        )
      )
        return false;
    }
  }
  return bodyFound;
}

@Injectable()
export class WhatsAppMessagingService {
  private readonly logger = new Logger(WhatsAppMessagingService.name);
  private drainRunning = false;
  private drainRequested = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: WhatsAppConnectionService,
    private readonly graph: WhatsAppGraphClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly automation: AutomationService,
  ) {}

  /** Event-triggered acceleration; durable leases and recovery own restart safety. */
  signalPending(): void {
    if (this.config.env !== "production") return;
    if (this.drainRunning) {
      this.drainRequested = true;
      return;
    }
    this.drainRunning = true;
    this.drainRequested = false;
    const work = async () => {
      try {
        const { waitUntil } = await import("@prisma/compute");
        const drain = this.processPending(new Date(), {
          limit: 3,
          deadlineAt: Date.now() + 15_000,
        });
        waitUntil(drain, { signal: AbortSignal.timeout(60_000) });
        await drain;
      } catch {
        this.logger.error(
          "WhatsApp event-triggered delivery failed; durable messages remain recoverable",
        );
      } finally {
        this.drainRunning = false;
        if (this.drainRequested) this.signalPending();
      }
    };
    void work();
  }

  async enqueue(input: EnqueueWhatsAppMessage): Promise<boolean> {
    if (!this.config.whatsapp.automationsEnabled) return false;
    const credentials = await this.connection.credentials();
    if (!credentials?.automationsEnabled) return false;
    const recipient = normalizePhone(input.recipient);
    if (
      !recipient ||
      !input.templateName ||
      input.dedupeKey.length > 128 ||
      input.parameters.some(
        (parameter) => typeof parameter !== "string" || parameter.length > 256,
      )
    )
      return false;
    const id = randomUUID();
    const rows = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      INSERT INTO whatsapp_outbox (id, dedupe_key, member_id, subscription_id, kind, recipient,
        template_name, parameters, expected_expiry)
      VALUES (${id}::uuid, ${input.dedupeKey}, ${input.memberId}::uuid, NULLIF(${input.subscriptionId ?? ""},'')::uuid,
        ${input.kind}, ${recipient}, ${input.templateName}, ${JSON.stringify(input.parameters)}::jsonb,
        NULLIF(${input.expectedExpiry ?? ""},'')::timestamptz)
      ON CONFLICT (dedupe_key) DO NOTHING RETURNING id
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    if (rows.length) this.signalPending();
    return rows.length > 0;
  }

  async enqueueReply(
    phone: string,
    eventKey: string,
    text: string,
    eventTimestamp: string,
    tx?: TxContext,
  ): Promise<boolean> {
    const recipient = normalizePhone(phone);
    const occurredAt = Number(eventTimestamp) * 1000;
    const now = Date.now();
    if (
      !recipient ||
      !Number.isFinite(occurredAt) ||
      occurredAt > now + 60_000 ||
      now - occurredAt >= 24 * 60 * 60_000 ||
      text.length > 4096
    )
      return false;
    const id = randomUUID();
    const parameters = JSON.stringify({
      text,
      occurredAt: new Date(occurredAt).toISOString(),
    });
    const plan = this.prisma.raw.sql`
      INSERT INTO whatsapp_outbox (id, dedupe_key, kind, recipient, parameters)
      VALUES (${id}::uuid, ${`verification:${eventKey}`}, 'verification', ${recipient}, ${parameters}::jsonb)
      ON CONFLICT (dedupe_key) DO NOTHING RETURNING id
    `
      .returnsRow({ id: "pg/uuid@1" })
      .build();
    const rows = await (tx
      ? tx.query(plan)
      : this.prisma.runtime().query(plan));
    return rows.length > 0;
  }

  /** Scheduled by the existing application job infrastructure. Never opens a transaction over HTTP. */
  async processPending(
    now = new Date(),
    options: { limit?: number; deadlineAt?: number } = {},
  ): Promise<number> {
    // The production-only guard also prevents accidental real messages from local databases.
    if (this.config.env !== "production") return 0;
    await this.prisma.runtime().execute(
      this.prisma.raw.sql`
      UPDATE whatsapp_outbox SET status = 'UNKNOWN', last_error = 'Worker interrupted; reconcile delivery before resending',
        locked_until = NULL, claim_token = NULL
      WHERE status = 'SENDING' AND locked_until < ${now.toISOString()}::timestamptz
    `
        .affectedCount()
        .build(),
    );
    const credentials = await this.connection.credentials();
    if (!credentials) return 0;
    let templates: Record<string, unknown>[] = [];
    if (
      this.config.whatsapp.automationsEnabled &&
      credentials.automationsEnabled
    ) {
      try {
        templates = await this.connection.approvedTemplates(credentials);
      } catch {
        return 0;
      } // Token/template inspection failed before any send; durable rows stay pending.
    }
    let processed = 0;
    const limit = Math.max(0, Math.min(20, options.limit ?? 20));
    for (let index = 0; index < limit; index++) {
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
        break;
      const claimToken = randomUUID();
      const [row] = await this.prisma.runtime().query(
        this.prisma.raw.sql`
        WITH candidate AS (
          SELECT id FROM whatsapp_outbox
          WHERE status IN ('PENDING','RETRY') AND next_attempt_at <= ${now.toISOString()}::timestamptz
            AND attempts < 5 AND (kind = 'verification' OR ${this.config.whatsapp.automationsEnabled && credentials.automationsEnabled})
          ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE whatsapp_outbox message SET status = 'SENDING', claim_token = ${claimToken}::uuid,
          locked_until = now() + interval '2 minutes', attempts = attempts + 1,
          next_attempt_at = ${now.toISOString()}::timestamptz
        FROM candidate WHERE message.id = candidate.id
        RETURNING message.id, message.dedupe_key AS "dedupeKey", COALESCE(message.member_id::text,'') AS "memberId",
          COALESCE(message.subscription_id::text,'') AS "subscriptionId", message.kind, message.recipient,
          COALESCE(message.template_name,'') AS "templateName", message.parameters,
          COALESCE(message.expected_expiry::text,'') AS "expectedExpiry", message.attempts
      `
          .returnsRow({
            id: "pg/uuid@1",
            dedupeKey: "pg/text@1",
            memberId: "pg/text@1",
            subscriptionId: "pg/text@1",
            kind: "pg/text@1",
            recipient: "pg/text@1",
            templateName: "pg/text@1",
            parameters: "pg/jsonb@1",
            expectedExpiry: "pg/text@1",
            attempts: "pg/int4@1",
          })
          .build(),
      );
      if (!row) break;
      processed++;
      let providerAttempted = false;
      try {
        const current = await this.connection.credentials();
        if (!current || current.phoneNumberId !== credentials.phoneNumberId) {
          await this.finish(
            row.id,
            claimToken,
            "RETRY",
            "Connection unavailable",
            60,
          );
          continue;
        }
        let body: Record<string, unknown>;
        if (row.kind === "verification") {
          const params = isRecord(row.parameters) ? row.parameters : {};
          if (
            typeof params.text !== "string" ||
            typeof params.occurredAt !== "string" ||
            now.getTime() - Date.parse(params.occurredAt) >= 24 * 60 * 60_000 ||
            !Number.isFinite(Date.parse(params.occurredAt))
          ) {
            await this.finish(
              row.id,
              claimToken,
              "SUPPRESSED",
              "Customer service window closed",
            );
            continue;
          }
          body = { type: "text", text: { body: params.text } };
        } else {
          if (
            this.config.automation.enabled &&
            !(await this.automation.isDeliveryCurrent(
              row.id,
              this.prisma.runtime(),
            ))
          ) {
            await this.finish(
              row.id,
              claimToken,
              "SUPPRESSED",
              "Scheduled task cancelled",
            );
            continue;
          }
          if (
            !this.config.whatsapp.automationsEnabled ||
            !current.automationsEnabled
          ) {
            await this.finish(
              row.id,
              claimToken,
              "RETRY",
              "Automations disabled",
              60,
            );
            continue;
          }
          const candidate =
            row.kind === "birthday"
              ? await isWhatsAppBirthdayEligible(
                  this.prisma,
                  row.memberId,
                  Number(row.dedupeKey.split(":").at(-1)),
                  now,
                )
              : row.kind === "membership-expiry" &&
                  row.subscriptionId &&
                  row.expectedExpiry
                ? await isWhatsAppReminderEligible(
                    this.prisma,
                    row.subscriptionId,
                    row.expectedExpiry,
                    now,
                  )
                : null;
          if (
            !candidate ||
            candidate.memberId !== row.memberId ||
            candidate.phone !== row.recipient
          ) {
            await this.finish(
              row.id,
              claimToken,
              "SUPPRESSED",
              "Member no longer eligible or consent changed",
            );
            continue;
          }
          const parameters =
            row.kind === "birthday"
              ? [candidate.firstName]
              : [
                  candidate.firstName,
                  "expiryDate" in candidate ? candidate.expiryDate : "",
                ];
          if (
            !templates.some((template) =>
              isUsableWhatsAppTemplate(
                template,
                row.templateName,
                this.config.whatsapp.templateLanguage,
                parameters.length,
              ),
            )
          ) {
            await this.finish(
              row.id,
              claimToken,
              "BLOCKED",
              "Approved template unavailable or unsupported parameters",
            );
            continue;
          }
          body = {
            type: "template",
            template: {
              name: row.templateName,
              language: { code: this.config.whatsapp.templateLanguage },
              components: [
                {
                  type: "body",
                  parameters: parameters.map((text) => ({
                    type: "text",
                    text,
                  })),
                },
              ],
            },
          };
        }
        providerAttempted = true;
        const response = await this.graph.request(
          `${current.phoneNumberId}/messages`,
          current.accessToken,
          {
            method: "POST",
            body: {
              messaging_product: "whatsapp",
              to: row.recipient.replace(/^\+/, ""),
              biz_opaque_callback_data: row.id,
              ...body,
            },
          },
        );
        const messages = Array.isArray(response.messages)
          ? response.messages
          : [];
        const message = isRecord(messages[0]) ? messages[0] : {};
        if (typeof message.id !== "string" || !message.id)
          throw new WhatsAppGraphError("SEND_RESPONSE", false, true);
        await this.prisma.runtime().execute(
          this.prisma.raw.sql`
          UPDATE whatsapp_outbox SET status = 'SENT', message_id = ${message.id}, sent_at = now(),
            last_error = NULL, locked_until = NULL, claim_token = NULL
          WHERE id = ${row.id}::uuid AND claim_token = ${claimToken}::uuid
        `
            .affectedCount()
            .build(),
        );
      } catch (error) {
        if (error instanceof WhatsAppGraphError) {
          const status = error.ambiguous
            ? "UNKNOWN"
            : error.retryable && row.attempts < 5
              ? "RETRY"
              : "FAILED";
          await this.finish(
            row.id,
            claimToken,
            status,
            `Meta error ${error.code}`,
            Math.max(
              error.retryAfterSeconds,
              Math.min(3600, 30 * 2 ** row.attempts),
            ),
          );
        } else {
          // Before submission a failed eligibility read is safe to retry; after
          // submission a failed persistence write has an unknown delivery outcome.
          await this.finish(
            row.id,
            claimToken,
            providerAttempted
              ? "UNKNOWN"
              : row.attempts < 5
                ? "RETRY"
                : "FAILED",
            providerAttempted
              ? "Processing interrupted; reconcile delivery before resending"
              : "Eligibility check unavailable",
            60,
          );
        }
      }
    }
    return processed;
  }

  private async finish(
    id: string,
    claimToken: string,
    status: string,
    error: string,
    retrySeconds = 0,
  ) {
    await this.prisma.runInTransaction(async (tx) => {
      const rows = await tx.query(
        this.prisma.raw.sql`
      UPDATE whatsapp_outbox SET status = ${status}, last_error = ${error}, locked_until = NULL,
        claim_token = NULL, next_attempt_at = GREATEST(now(),next_attempt_at) + make_interval(secs => ${retrySeconds})
      WHERE id = ${id}::uuid AND claim_token = ${claimToken}::uuid
      RETURNING id
    `
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
      if (this.config.automation.enabled) {
        for (const row of rows)
          await this.automation.completeDelivery(row.id, tx);
      }
    });
  }

  /** Signed delivery/read events reconcile even a send whose HTTP response was lost. */
  async applyStatus(payload: Record<string, unknown>): Promise<void> {
    if (
      typeof payload.id !== "string" ||
      typeof payload.status !== "string" ||
      !["sent", "delivered", "read", "failed"].includes(payload.status)
    )
      return;
    const callback =
      typeof payload.biz_opaque_callback_data === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        payload.biz_opaque_callback_data,
      )
        ? payload.biz_opaque_callback_data
        : "";
    const seconds = Number(payload.timestamp);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 8_640_000_000_000)
      return;
    const timestamp = new Date(seconds * 1000).toISOString();
    const status = payload.status;
    const messageId = payload.id;
    await this.prisma.runInTransaction(async (tx) => {
      // Provider IDs are indexed, not unique in the existing schema. Serialize
      // reconciliation per ID and select one row, preferring its established owner.
      await tx.query(
        this.prisma.raw.sql`
        SELECT true AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${`whatsapp-status:${messageId}`}))) AS guard
      `
          .returnsRow({ locked: "pg/bool@1" })
          .build(),
      );
      const rows = await tx.query(
        this.prisma.raw.sql`
      WITH target AS (
        SELECT id FROM whatsapp_outbox
        WHERE message_id = ${messageId} OR (id = NULLIF(${callback},'')::uuid AND message_id IS NULL)
        ORDER BY CASE WHEN message_id = ${messageId} THEN 0 ELSE 1 END, created_at, id
        LIMIT 1 FOR UPDATE
      )
      UPDATE whatsapp_outbox SET message_id = COALESCE(message_id,${messageId}),
        status = CASE WHEN delivery_status = 'failed' AND ${status} = 'sent' THEN status
          WHEN ${status} = 'failed' AND COALESCE(delivery_status,'') NOT IN ('delivered','read') THEN 'FAILED'
          WHEN ${status} <> 'failed' THEN 'SENT' ELSE status END,
        delivery_status = CASE WHEN delivery_status = 'read' THEN 'read'
          WHEN delivery_status = 'delivered' AND ${status} IN ('sent','failed') THEN 'delivered'
          WHEN delivery_status = 'failed' AND ${status} = 'sent' THEN 'failed'
          ELSE ${status} END,
        sent_at = CASE WHEN ${status} <> 'failed' THEN COALESCE(sent_at,${timestamp}::timestamptz) ELSE sent_at END,
        delivered_at = CASE WHEN ${status} IN ('delivered','read') THEN COALESCE(delivered_at,${timestamp}::timestamptz) ELSE delivered_at END,
        read_at = CASE WHEN ${status} = 'read' THEN COALESCE(read_at,${timestamp}::timestamptz) ELSE read_at END,
        last_error = CASE WHEN ${status} = 'failed' AND COALESCE(delivery_status,'') NOT IN ('delivered','read') THEN 'Meta reported delivery failure'
          WHEN delivery_status = 'failed' AND ${status} = 'sent' THEN last_error ELSE NULL END,
        locked_until = NULL, claim_token = NULL
      WHERE id = (SELECT id FROM target)
      RETURNING id
    `
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
      if (this.config.automation.enabled) {
        for (const row of rows)
          await this.automation.completeDelivery(row.id, tx);
      }
    });
  }
}
