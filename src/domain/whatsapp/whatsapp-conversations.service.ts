import { Injectable } from "@nestjs/common";
import { AppError } from "../../core/errors/app-error";
import { ErrorCode } from "../../core/errors/error-codes";
import type { Page, PaginationQuery } from "../../core/http/pagination";
import { resolvePage } from "../../core/http/pagination";
import { PrismaService } from "../../core/prisma/prisma.service";
import { isRecord } from "./whatsapp-graph";

export interface WhatsAppConversationMessage {
  id: string;
  contactId: string;
  source: "CLOUD_API" | "BUSINESS_APP";
  direction: "INBOUND" | "OUTBOUND";
  type: string;
  content: string | null;
  timestamp: string;
}
export interface WhatsAppConversation {
  contactId: string;
  phone: string | null;
  displayName: string | null;
  lastMessageAt: string | null;
  lastMessageSource: "CLOUD_API" | "BUSINESS_APP" | null;
}

export function parseBusinessAppEchoes(
  value: Record<string, unknown>,
  businessPhone: string,
) {
  const messages: Record<string, unknown>[] = [];
  let invalid = 0;
  if (
    value.messaging_product !== "whatsapp" ||
    !Array.isArray(value.message_echoes) ||
    value.message_echoes.length === 0
  )
    return { messages, invalid: 1 };
  for (const item of value.message_echoes) {
    if (
      !isRecord(item) ||
      typeof item.to !== "string" ||
      !/^[1-9]\d{6,14}$/.test(item.to) ||
      item.from !== businessPhone ||
      typeof item.id !== "string" ||
      !/^[!-~]{1,512}$/.test(item.id) ||
      typeof item.type !== "string" ||
      !/^[a-z_]{1,40}$/.test(item.type) ||
      typeof item.timestamp !== "string" ||
      !/^\d{1,12}$/.test(item.timestamp) ||
      Number(item.timestamp) > 253402300799
    ) {
      invalid++;
      continue;
    }
    messages.push(item);
  }
  return { messages, invalid };
}

const boundedText = (value: unknown, max = 4096): string | null =>
  typeof value === "string" ? value.slice(0, max) : null;

/** Allowlisted content only: no URLs, media downloads, tokens or raw payload API. */
export function conversationContent(
  message: Record<string, unknown>,
): string | null {
  if (typeof message.type !== "string") return null;
  const body = isRecord(message[message.type])
    ? (message[message.type] as Record<string, unknown>)
    : {};
  switch (message.type) {
    case "text":
      return boundedText(body.body);
    case "image":
    case "video":
      return boundedText(body.caption);
    case "document":
      return boundedText(body.caption) ?? boundedText(body.filename, 256);
    case "button":
      return boundedText(body.text);
    case "reaction":
      return boundedText(body.emoji, 64);
    case "interactive": {
      const reply = isRecord(body.button_reply)
        ? body.button_reply
        : body.list_reply;
      return isRecord(reply) ? boundedText(reply.title) : null;
    }
    case "location": {
      if (
        typeof body.latitude !== "number" ||
        typeof body.longitude !== "number" ||
        !Number.isFinite(body.latitude) ||
        !Number.isFinite(body.longitude) ||
        Math.abs(body.latitude) > 90 ||
        Math.abs(body.longitude) > 180
      )
        return null;
      return [
        boundedText(body.name, 256),
        boundedText(body.address, 512),
        `${body.latitude}, ${body.longitude}`,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "template":
      return boundedText(body.name, 256);
    case "contacts": {
      if (!Array.isArray(message.contacts)) return null;
      const names = message.contacts.slice(0, 10).flatMap((contact) => {
        if (!isRecord(contact) || !isRecord(contact.name)) return [];
        const label = boundedText(contact.name.formatted_name, 160);
        return label ? [label] : [];
      });
      return names.length ? names.join(" · ") : null;
    }
    default:
      return null;
  }
}

/** Rebuildable read model over immutable inbox bodies and acknowledged sends.
 * The primary connection invariant also scopes the existing singleton outbox.
 * SQL groups BEFORE pagination, so retries/batches never duplicate threads.
 */
@Injectable()
export class WhatsAppConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  async conversations(
    query: PaginationQuery,
  ): Promise<Page<WhatsAppConversation>> {
    const { page, pageSize, skip } = this.bounds(query);
    const result = await this.read("contacts", "", pageSize, skip);
    const items = result.rows.map((row) => {
      if (!isRecord(row) || typeof row.contact_id !== "string")
        throw this.invalidResult();
      return {
        contactId: row.contact_id,
        phone: `+${row.contact_id}`,
        displayName: boundedText(row.display_name, 160),
        lastMessageAt: new Date(Number(row.seconds) * 1000).toISOString(),
        lastMessageSource:
          row.source === "BUSINESS_APP"
            ? ("BUSINESS_APP" as const)
            : ("CLOUD_API" as const),
      };
    });
    return {
      items,
      page,
      pageSize,
      total: result.total,
      hasMore: skip + items.length < result.total,
    };
  }

  async messages(
    contactId: string,
    query: PaginationQuery,
  ): Promise<Page<WhatsAppConversationMessage>> {
    if (!/^[1-9]\d{6,14}$/.test(contactId))
      throw new AppError(ErrorCode.INVALID_INPUT, {
        message: "Invalid WhatsApp contact identifier",
      });
    const { page, pageSize, skip } = this.bounds(query);
    const result = await this.read("messages", contactId, pageSize, skip);
    const items = result.rows.map((row) => {
      if (
        !isRecord(row) ||
        typeof row.message_id !== "string" ||
        !isRecord(row.body) ||
        typeof row.contact_id !== "string"
      )
        throw this.invalidResult();
      return {
        id: row.message_id,
        contactId: row.contact_id,
        source:
          row.source === "BUSINESS_APP"
            ? ("BUSINESS_APP" as const)
            : ("CLOUD_API" as const),
        direction:
          row.direction === "INBOUND"
            ? ("INBOUND" as const)
            : ("OUTBOUND" as const),
        type: String(row.body.type),
        content: conversationContent(row.body),
        timestamp: new Date(Number(row.seconds) * 1000).toISOString(),
      };
    });
    return {
      items,
      page,
      pageSize,
      total: result.total,
      hasMore: skip + items.length < result.total,
    };
  }

  private bounds(query: PaginationQuery) {
    const resolved = resolvePage(query);
    if (resolved.page > 100_000 || !Number.isSafeInteger(resolved.skip))
      throw new AppError(ErrorCode.INVALID_INPUT, {
        message: "WhatsApp pagination exceeds its bounds",
      });
    return resolved;
  }

  private invalidResult() {
    return new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
      message: "WhatsApp conversation history is unavailable",
    });
  }

  private async read(
    kind: "contacts" | "messages",
    contactId: string,
    pageSize: number,
    skip: number,
  ) {
    // CASE guards every JSON array and numeric conversion: archives are untrusted.
    // One statement keeps page rows/count consistent. Failed/pending archives
    // stay hidden until the durable worker successfully processes them.
    const [row] = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      WITH requested AS (
        SELECT ${kind}::text AS kind, ${contactId}::text AS contact_id,
          ${pageSize}::int AS page_size, ${skip}::int AS skip
      ), account AS (
        SELECT business_account_id, phone_number_id,
          regexp_replace(display_phone,'[^0-9]','','g') AS business_phone
        FROM whatsapp_connections WHERE id='primary'
      ), archived AS (
        SELECT i.*, a.business_phone FROM whatsapp_inbox i JOIN account a
          ON i.business_account_id=a.business_account_id AND i.phone_number_id=a.phone_number_id
        WHERE i.status='PROCESSED' AND i.event_type IN ('messages','smb_message_echoes')
      ), candidates AS (
        SELECT payload AS body, payload->>'from' AS contact_id,
          'CLOUD_API'::text AS source, 'INBOUND'::text AS direction, 2 AS priority,
          received_at, id::text AS stable_id,
          (SELECT c->'profile'->>'name' FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(payload->'contacts')='array' THEN payload->'contacts' ELSE '[]'::jsonb END
          ) c WHERE c->>'wa_id'=payload->>'from' AND jsonb_typeof(c->'wa_id')='string'
            AND jsonb_typeof(c->'profile'->'name')='string' LIMIT 1) AS display_name
        FROM archived WHERE kind='message' AND jsonb_typeof(payload->'from')='string'
        UNION ALL
        SELECT m, m->>'to', 'BUSINESS_APP', 'OUTBOUND', 1, received_at, id::text, NULL
        FROM archived CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload->'value'->'message_echoes')='array'
            THEN payload->'value'->'message_echoes' ELSE '[]'::jsonb END
        ) m WHERE event_type='smb_message_echoes' AND m->>'from'=business_phone
          AND jsonb_typeof(m->'from')='string' AND jsonb_typeof(m->'to')='string'
          AND payload->'value'->>'messaging_product'='whatsapp'
        UNION ALL
        SELECT jsonb_build_object('id',o.message_id,'timestamp',floor(extract(epoch FROM o.sent_at))::text,
            'type',CASE WHEN o.kind='verification' THEN 'text' ELSE 'template' END,
            'text',jsonb_build_object('body',o.parameters->>'text'),
            'template',jsonb_build_object('name',o.template_name)),
          regexp_replace(o.recipient,'^\\+','','g'), 'CLOUD_API', 'OUTBOUND', 0,
          o.created_at, o.id::text, NULL
        FROM whatsapp_outbox o CROSS JOIN account
        WHERE o.message_id IS NOT NULL AND o.sent_at IS NOT NULL
      ), valid AS (
        SELECT *, body->>'id' AS message_id,
          CASE WHEN body->>'timestamp' ~ '^[0-9]{1,12}$'
            THEN (body->>'timestamp')::bigint ELSE NULL END AS seconds
        FROM candidates WHERE contact_id ~ '^[1-9][0-9]{6,14}$'
          AND jsonb_typeof(body)='object' AND jsonb_typeof(body->'id')='string'
          AND jsonb_typeof(body->'timestamp')='string' AND jsonb_typeof(body->'type')='string'
          AND body->>'id' ~ '^[!-~]+$' AND length(body->>'id') BETWEEN 1 AND 512
          AND body->>'type' ~ '^[a-z_]{1,40}$'
      ), deduplicated AS (
        SELECT DISTINCT ON (message_id) * FROM valid
        WHERE seconds BETWEEN 0 AND 253402300799
        ORDER BY message_id, priority, received_at, stable_id
      ), revisions AS (
        SELECT DISTINCT ON (contact_id, direction, original_id) contact_id, direction, original_id,body
        FROM (
          SELECT *,CASE WHEN body->>'type'='edit' THEN body->'edit'->>'original_message_id'
            ELSE body->'revoke'->>'original_message_id' END AS original_id
          FROM deduplicated WHERE body->>'type' IN ('edit','revoke')
            AND (body->>'type'='revoke' OR (jsonb_typeof(body->'edit'->'message')='object'
              AND jsonb_typeof(body->'edit'->'message'->'type')='string'
              AND body->'edit'->'message'->>'type' ~ '^[a-z_]{1,40}$'))
        ) r WHERE original_id ~ '^[!-~]+$' AND length(original_id) BETWEEN 1 AND 512
          AND CASE WHEN body->>'type'='edit' THEN jsonb_typeof(body->'edit'->'original_message_id')
            ELSE jsonb_typeof(body->'revoke'->'original_message_id') END='string'
        ORDER BY contact_id,direction,original_id,seconds DESC,
          (body->>'type'='revoke') DESC,message_id DESC
      ), messages AS (
        SELECT d.message_id,d.contact_id,d.source,d.direction,d.seconds,
          CASE WHEN r.body->>'type'='revoke' THEN jsonb_build_object('type','revoked')
            WHEN r.body->>'type'='edit' AND jsonb_typeof(r.body->'edit'->'message')='object'
              AND jsonb_typeof(r.body->'edit'->'message'->'type')='string'
              AND r.body->'edit'->'message'->>'type' ~ '^[a-z_]{1,40}$' THEN r.body->'edit'->'message'
            ELSE d.body END AS body
        FROM deduplicated d LEFT JOIN revisions r ON d.message_id=r.original_id
          AND d.contact_id=r.contact_id AND d.direction=r.direction
        WHERE d.body->>'type' NOT IN ('edit','revoke')
      ), contacts AS (
        SELECT DISTINCT ON (contact_id) contact_id, seconds, source,
          COALESCE(
            (SELECT left(v.display_name,160) FROM valid v WHERE v.contact_id=m.contact_id
              AND v.display_name IS NOT NULL ORDER BY v.seconds DESC,v.stable_id DESC LIMIT 1),
            (SELECT c.display_name FROM whatsapp_contacts c JOIN account a
              ON c.business_account_id=a.business_account_id AND c.phone_number_id=a.phone_number_id
              WHERE c.contact_id=m.contact_id AND NOT c.removed)
          ) AS display_name
        FROM messages m ORDER BY contact_id,seconds DESC,message_id DESC
      ) SELECT jsonb_build_object(
        'total',CASE WHEN r.kind='contacts' THEN (SELECT count(*) FROM contacts)
          ELSE (SELECT count(*) FROM messages WHERE contact_id=r.contact_id) END,
        'rows',CASE WHEN r.kind='contacts' THEN (SELECT COALESCE(jsonb_agg(p),'[]'::jsonb) FROM (
            SELECT * FROM contacts ORDER BY seconds DESC,contact_id
              LIMIT r.page_size OFFSET r.skip) p)
          ELSE (SELECT COALESCE(jsonb_agg(p),'[]'::jsonb) FROM (
            SELECT message_id,contact_id,source,direction,seconds,body FROM messages
            WHERE contact_id=r.contact_id ORDER BY seconds,message_id
              LIMIT r.page_size OFFSET r.skip) p) END
      ) AS result FROM requested r
    `
        .returnsRow({ result: "pg/jsonb@1" })
        .build(),
    );
    if (
      !row ||
      !isRecord(row.result) ||
      !Array.isArray(row.result.rows) ||
      typeof row.result.total !== "number" ||
      !Number.isSafeInteger(row.result.total) ||
      row.result.total < 0
    )
      throw this.invalidResult();
    return { rows: row.result.rows as unknown[], total: row.result.total };
  }
}
