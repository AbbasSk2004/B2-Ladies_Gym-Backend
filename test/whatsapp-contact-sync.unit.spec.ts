import {
  applyWhatsAppContactChange,
  parseWhatsAppContactChanges,
} from "../src/domain/whatsapp/whatsapp-contact-sync";
import {
  safeWhatsAppSync,
  whatsAppSyncProgress,
} from "../src/domain/whatsapp/whatsapp-connection.service";
import { normalizeWhatsAppEvents } from "../src/domain/whatsapp/whatsapp.service";

const contact = (
  action = "add",
  timestamp = "1793786400",
  fullName: string | undefined = "Training contact",
) => ({
  type: "contact",
  action,
  contact: {
    phone_number: "96171111111",
    ...(action === "remove" || fullName === undefined
      ? {}
      : { full_name: fullName }),
  },
  metadata: { timestamp },
});
const change = (
  action = "add",
  timestamp = "1793786400",
  fullName: string | undefined = "Training contact",
) =>
  parseWhatsAppContactChanges({
    state_sync: [contact(action, timestamp, fullName)],
  }).changes[0]!;

describe("Documented Business App contact lifecycle and ordering", () => {
  it("normalizes add/edit and remove with optional missing names", () => {
    const result = parseWhatsAppContactChanges({
      state_sync: [
        contact(),
        contact("add", "1793786401", "Edited name"),
        contact("remove", "1793786402", undefined),
      ],
    });
    expect(result.invalid).toBe(0);
    expect(result.changes).toHaveLength(3);
    let record = applyWhatsAppContactChange(null, result.changes[0]!);
    expect(record).toMatchObject({
      contactId: "96171111111",
      phone: "+96171111111",
      displayName: "Training contact",
      removed: false,
    });
    record = applyWhatsAppContactChange(record, result.changes[1]!);
    expect(record.displayName).toBe("Edited name");
    record = applyWhatsAppContactChange(record, result.changes[2]!);
    expect(record).toMatchObject({ removed: true, displayName: null });
  });
  it("uses documented add for edits and rejects invented update/delete actions", () => {
    expect(
      parseWhatsAppContactChanges({
        state_sync: [contact("update"), contact("delete")],
      }),
    ).toMatchObject({ changes: [], invalid: 2 });
  });
  it("safely handles repeated delivery and preserves tombstones against late older additions", () => {
    const original = applyWhatsAppContactChange(null, change());
    expect(applyWhatsAppContactChange(original, change())).toBe(original);
    const removed = applyWhatsAppContactChange(
      original,
      change("remove", "1793786401"),
    );
    expect(applyWhatsAppContactChange(removed, change())).toBe(removed);
    expect(
      applyWhatsAppContactChange(removed, change("add", "1793786402")),
    ).toMatchObject({ removed: false });
  });
  it("converges when same-time removal and addition arrive in opposite orders", () => {
    const add = change();
    const remove = change("remove");
    const first = applyWhatsAppContactChange(
      applyWhatsAppContactChange(null, add),
      remove,
    );
    const second = applyWhatsAppContactChange(
      applyWhatsAppContactChange(null, remove),
      add,
    );
    expect(first).toEqual(second);
    expect(first.removed).toBe(true);
  });
  it("normalizes only stable phone identity and never matches by name", () => {
    const sameName = contact();
    sameName.contact.phone_number = "+96172222222";
    const result = parseWhatsAppContactChanges({
      state_sync: [contact(), sameName],
    });
    expect(result.changes.map((item) => item.contactId)).toEqual([
      "96171111111",
      "96172222222",
    ]);
    expect(() =>
      applyWhatsAppContactChange(
        applyWhatsAppContactChange(null, result.changes[0]!),
        result.changes[1]!,
      ),
    ).toThrow("Contact identity mismatch");
  });
  it("handles malformed records in a batch, optional names, and unknown state types", () => {
    const invalidPhone = contact();
    invalidPhone.contact.phone_number = "invalid";
    const missingTimestamp = { ...contact(), metadata: {} };
    const result = parseWhatsAppContactChanges({
      state_sync: [
        null,
        invalidPhone,
        missingTimestamp,
        contact("add", "99999999999999"),
        { type: "future_state" },
        {
          ...contact(),
          contact: { phone_number: "96171111111", first_name: "  First  " },
        },
      ],
    });
    expect(result.invalid).toBe(4);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.displayName).toBe("First");
  });
});

describe("Authoritative history progress and private operational output", () => {
  it("reports active materialization without claiming contact synchronization complete", () => {
    expect(
      safeWhatsAppSync({
        contacts: {
          status: "COMPLETE",
          materialization: "ACTIVE",
          progress: 100,
          validatedContacts: 2,
          invalidContacts: 1,
        },
      }),
    ).toEqual({
      contacts: {
        status: "RECEIVING",
        materialization: "ACTIVE",
        validatedContacts: 2,
        invalidContacts: 1,
      },
    });
  });
  it("does not accept generic, contact, invalid or clamped progress as history completion", () => {
    for (const value of [
      { progress: 100 },
      { metadata: { progress: 100 } },
      { state_sync: [contact()], progress: 100 },
      { history: [{ metadata: { progress: 101 } }] },
      { history: [{ metadata: { progress: NaN } }] },
      { history: [{ metadata: { progress: 100 } }] },
      { history: [{ metadata: { phase: 99, chunk_order: 1, progress: 100 } }] },
    ]) {
      expect(whatsAppSyncProgress(value).progress).toBe(0);
    }
    expect(
      whatsAppSyncProgress({
        history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 } }],
      }).progress,
    ).toBe(100);
    expect(whatsAppSyncProgress({ messages: [] }).progress).toBe(0);
  });
  it("does not mistake phase 2 for completion, and reads the documented declined-history code", () => {
    expect(
      whatsAppSyncProgress({
        history: [{ metadata: { phase: 2, chunk_order: 4, progress: 80 } }],
      }),
    ).toEqual({ progress: 80, denied: false, phases: { "2": 4 } });
    expect(
      whatsAppSyncProgress({ history: [{ errors: [{ code: 2593109 }] }] })
        .denied,
    ).toBe(true);
  });
  it("never exposes tokens, raw contacts or payloads, and corrects unsupported old completion", () => {
    const result = safeWhatsAppSync({
      historySharing: true,
      access_token: "secret",
      contacts: { status: "COMPLETE", progress: 100, contacts: [contact()] },
      history: {
        status: "COMPLETE",
        progress: 100,
        payload: "private",
        requestId: "safe-reference",
      },
    });
    expect(result).toEqual({
      historySharing: true,
      contacts: {
        status: "RECEIVING",
        materialization: "AWAITING_SCHEMA_APPROVAL",
      },
      history: {
        status: "RECEIVING",
        requestId: "safe-reference",
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /secret|private|Training contact/,
    );
    expect(
      safeWhatsAppSync({
        history: {
          status: "COMPLETE",
          completionEvidence: "HISTORY_PROGRESS_100",
          progress: 100,
        },
      }),
    ).toEqual({ history: { status: "COMPLETE", progress: 100 } });
  });
});

describe("Webhook identifier and timestamp validation", () => {
  const envelope = (from = "96171111111", timestamp = "1793786400") => ({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "974549005720397",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "1374877482380790" },
              messages: [
                {
                  from,
                  id: "wamid.synthetic",
                  type: "text",
                  timestamp,
                  text: { body: "Synthetic" },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  it.each(["not-a-phone", "", "+96171111111", "1".repeat(20)])(
    "rejects invalid contact identifier %s",
    (from) => {
      expect(() => normalizeWhatsAppEvents(envelope(from))).toThrow();
    },
  );
  it.each(["9999999999999999", "-1", "NaN", "253402300800"])(
    "rejects timestamps that cannot be displayed safely %s",
    (timestamp) => {
      expect(() =>
        normalizeWhatsAppEvents(envelope("96171111111", timestamp)),
      ).toThrow();
    },
  );
});
