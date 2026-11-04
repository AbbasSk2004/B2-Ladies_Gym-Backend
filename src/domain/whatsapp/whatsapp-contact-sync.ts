import { createHash } from "node:crypto";
import { isRecord } from "./whatsapp-graph";

export interface WhatsAppContactChange {
  contactId: string;
  phone: string;
  /** Meta uses add for both a newly added and an edited contact. */
  action: "add" | "remove";
  displayName: string | null;
  timestamp: string;
  eventKey: string;
}

export interface WhatsAppContactRecord extends WhatsAppContactChange {
  removed: boolean;
}

/** Documented Unix seconds, restricted to dates representable as ordinary ISO years. */
export function contactTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{1,12}$/.test(value)) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) &&
    seconds >= 0 &&
    seconds <= 253402300799
    ? String(seconds)
    : null;
}

function name(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return (
    value
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, 160) || null
  );
}

/**
 * Only the documented contact lifecycle shape is interpreted. Unknown state
 * types remain in the raw inbox for future support, without modifying members.
 * Persistence requires a separate directory table and is intentionally pending
 * migration approval; this pure parser/reducer never touches a database.
 */
export function parseWhatsAppContactChanges(value: Record<string, unknown>): {
  changes: WhatsAppContactChange[];
  invalid: number;
} {
  const changes: WhatsAppContactChange[] = [];
  let invalid = 0;
  if (!Array.isArray(value.state_sync)) return { changes, invalid: 1 };
  for (const raw of value.state_sync) {
    if (!isRecord(raw)) {
      invalid++;
      continue;
    }
    if (raw.type !== "contact") continue;
    if (
      !isRecord(raw.contact) ||
      !isRecord(raw.metadata) ||
      typeof raw.action !== "string" ||
      !["add", "remove"].includes(raw.action)
    ) {
      invalid++;
      continue;
    }
    const timestamp = contactTimestamp(raw.metadata.timestamp);
    const phone = raw.contact.phone_number;
    if (
      !timestamp ||
      typeof phone !== "string" ||
      !/^\+?[1-9]\d{6,14}$/.test(phone)
    ) {
      invalid++;
      continue;
    }
    const contactId = phone.replace(/^\+/, "");
    const action = raw.action as "add" | "remove";
    const displayName =
      action === "remove"
        ? null
        : (name(raw.contact.full_name) ?? name(raw.contact.first_name));
    const eventKey = createHash("sha256")
      .update(JSON.stringify([contactId, timestamp, action, displayName]))
      .digest("hex");
    changes.push({
      contactId,
      phone: `+${contactId}`,
      action,
      displayName,
      timestamp,
      eventKey,
    });
  }
  return { changes, invalid };
}

/** Timestamp ordering plus deterministic ties makes replay/batch order harmless. */
export function applyWhatsAppContactChange(
  current: WhatsAppContactRecord | null,
  change: WhatsAppContactChange,
): WhatsAppContactRecord {
  if (current) {
    if (current.contactId !== change.contactId)
      throw new Error("Contact identity mismatch");
    const previous = Number(current.timestamp);
    const next = Number(change.timestamp);
    if (next < previous || current.eventKey === change.eventKey) return current;
    if (next === previous) {
      // No reliable tie ordering is supplied by Meta. A same-time deletion
      // wins conservatively; same-time edits converge by their fixed digest.
      if (current.removed && change.action !== "remove") return current;
      if (
        current.removed === (change.action === "remove") &&
        change.eventKey <= current.eventKey
      )
        return current;
    }
  }
  return { ...change, removed: change.action === "remove" };
}
