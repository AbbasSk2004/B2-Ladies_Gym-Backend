import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
} from "@nestjs/common";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { AppError } from "../../core/errors/app-error";
import { ErrorCode } from "../../core/errors/error-codes";
import {
  WHATSAPP_EVENT_ACCEPTOR,
  type WhatsAppEventAcceptor,
  type WhatsAppWebhookEvent,
} from "./whatsapp-events";
import { contactTimestamp } from "./whatsapp-contact-sync";

@Injectable()
export class WhatsAppWebhookService implements OnModuleInit {
  private readonly logger = new Logger(WhatsAppWebhookService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(WHATSAPP_EVENT_ACCEPTOR)
    private readonly events: WhatsAppEventAcceptor,
  ) {}

  onModuleInit(): void {
    if (!this.config.whatsapp.webhookVerifyToken) {
      this.logger.warn(
        "WHATSAPP_WEBHOOK_VERIFY_TOKEN is unset; callback verification is unavailable",
      );
    }
    if (!this.config.whatsapp.appSecret) {
      this.logger.warn(
        "META_APP_SECRET is unset; WhatsApp POST requests will be rejected",
      );
    }
  }

  verify(mode: unknown, token: unknown, challenge: unknown): string {
    const expectedToken = this.config.whatsapp.webhookVerifyToken;
    if (!expectedToken) {
      throw unavailable("WHATSAPP_WEBHOOK_VERIFY_TOKEN is not configured");
    }

    if (
      mode !== "subscribe" ||
      typeof token !== "string" ||
      token.length === 0 ||
      typeof challenge !== "string" ||
      challenge.length === 0
    ) {
      throw forbidden("Webhook verification failed");
    }

    // Fixed-size digests let timingSafeEqual handle tokens of different lengths
    // without exposing the configured length. No trimming or coercion of input.
    const expected = createHash("sha256").update(expectedToken).digest();
    const actual = createHash("sha256").update(token).digest();
    if (!timingSafeEqual(expected, actual))
      throw forbidden("Webhook verification failed");

    return challenge;
  }

  async receive(
    rawBody: Buffer | undefined,
    signature: string | string[] | undefined,
  ): Promise<{ received: true }> {
    const secret = this.config.whatsapp.appSecret;
    if (!secret) throw unavailable("META_APP_SECRET is not configured");
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw unavailable(
        "Raw request body is unavailable; the webhook signature cannot be verified",
      );
    }

    // Require Meta's complete header format. Duplicate headers, trailing text,
    // or a bare digest must never be accepted by a permissive hex decoder.
    const match =
      typeof signature === "string"
        ? /^sha256=([a-fA-F0-9]{64})$/.exec(signature)
        : null;
    if (!match) throw forbidden("Webhook signature verification failed");
    const expected = createHmac("sha256", secret).update(rawBody).digest();
    const actual = Buffer.from(match[1]!, "hex");
    if (!timingSafeEqual(expected, actual))
      throw forbidden("Webhook signature verification failed");

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw invalidPayload();
    }

    const events = normalizeWhatsAppEvents(payload);
    try {
      await this.events.accept(events);
    } catch {
      throw unavailable(
        "WhatsApp event persistence failed; delivery has not been accepted",
      );
    }
    return { received: true };
  }
}

/** Validate the signed envelope while retaining fields added by Meta later. */
export function normalizeWhatsAppEvents(
  payload: unknown,
): WhatsAppWebhookEvent[] {
  if (!isRecord(payload) || payload.object !== "whatsapp_business_account")
    throw invalidPayload();
  const entries = nonEmptyArray(payload.entry);
  const events = new Map<string, WhatsAppWebhookEvent>();

  for (const rawEntry of entries) {
    const entry = record(rawEntry);
    const businessAccountId = text(entry.id);
    for (const rawChange of nonEmptyArray(entry.changes)) {
      const change = record(rawChange);
      const field = text(change.field);
      const value = record(change.value);

      if (field !== "messages") {
        addChange(events, businessAccountId, field, value);
        continue;
      }

      if (value.messaging_product !== "whatsapp") throw invalidPayload();
      const metadata = record(value.metadata);
      const phoneNumberId = text(metadata.phone_number_id);
      const messages =
        value.messages === undefined ? [] : nonEmptyArray(value.messages);
      const statuses =
        value.statuses === undefined ? [] : nonEmptyArray(value.statuses);

      for (const rawMessage of messages) {
        const message = record(rawMessage);
        const id = text(message.id);
        contactIdentifier(message.from);
        text(message.type);
        const occurredAt = timestamp(message.timestamp);
        const eventKey = key(["message", businessAccountId, phoneNumberId, id]);
        events.set(eventKey, {
          kind: "message",
          eventKey,
          businessAccountId,
          phoneNumberId,
          occurredAt,
          payload: {
            ...message,
            metadata,
            ...(value.contacts === undefined
              ? {}
              : { contacts: value.contacts }),
          },
        });
      }

      for (const rawStatus of statuses) {
        const status = record(rawStatus);
        const id = text(status.id);
        contactIdentifier(status.recipient_id);
        const state = text(status.status);
        const occurredAt = timestamp(status.timestamp);
        // A delivery and a read notification for one message are separate events.
        const eventKey = key([
          "status",
          businessAccountId,
          phoneNumberId,
          id,
          state,
          occurredAt,
        ]);
        events.set(eventKey, {
          kind: "status",
          eventKey,
          businessAccountId,
          phoneNumberId,
          occurredAt,
          payload: { ...status, metadata },
        });
      }

      // Signed errors or newly introduced change types are retained, rather
      // than acknowledged and dropped. The eventual inbox can classify them.
      if (messages.length === 0 && statuses.length === 0) {
        addChange(events, businessAccountId, field, value, phoneNumberId);
      } else {
        const other = Object.fromEntries(
          Object.entries(value).filter(
            ([name]) =>
              ![
                "messaging_product",
                "metadata",
                "messages",
                "statuses",
                "contacts",
              ].includes(name),
          ),
        );
        if (Object.keys(other).length > 0) {
          addChange(
            events,
            businessAccountId,
            field,
            { ...other, metadata },
            phoneNumberId,
          );
        }
      }
    }
  }

  return [...events.values()];
}

function addChange(
  events: Map<string, WhatsAppWebhookEvent>,
  businessAccountId: string,
  field: string,
  value: Record<string, unknown>,
  phoneNumberId: string | null = null,
): void {
  if (
    isRecord(value.metadata) &&
    typeof value.metadata.phone_number_id === "string"
  ) {
    phoneNumberId = value.metadata.phone_number_id;
  }
  if (
    field === "account_update" &&
    isRecord(value.waba_info) &&
    typeof value.waba_info.waba_id === "string"
  ) {
    businessAccountId = value.waba_info.waba_id;
  }
  const eventKey = key(["change", businessAccountId, field, value]);
  events.set(eventKey, {
    kind: "change",
    eventKey,
    businessAccountId,
    phoneNumberId,
    occurredAt: null,
    payload: { field, value },
  });
}

/** Stable identity even when a retry orders JSON object keys differently. */
function key(parts: unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(parts)))
    .digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((name) => [name, canonical(value[name])]),
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw invalidPayload();
  return value;
}

function nonEmptyArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw invalidPayload();
  return value;
}

function text(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 512 ||
    /\p{Cc}/u.test(value)
  )
    throw invalidPayload();
  return value;
}

function timestamp(value: unknown): string {
  const result = contactTimestamp(value);
  if (result === null) throw invalidPayload();
  return result;
}

function contactIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9]\d{6,14}$/.test(value))
    throw invalidPayload();
  return value;
}

function forbidden(message: string): AppError {
  return new AppError(ErrorCode.FORBIDDEN, { message });
}

function unavailable(message: string): AppError {
  return new AppError(ErrorCode.SERVICE_UNAVAILABLE, { message });
}

function invalidPayload(): AppError {
  return new AppError(ErrorCode.INVALID_INPUT, {
    status: HttpStatus.BAD_REQUEST,
    message: "Invalid WhatsApp webhook payload",
  });
}
