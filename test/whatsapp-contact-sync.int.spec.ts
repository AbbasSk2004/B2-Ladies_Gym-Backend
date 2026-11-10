import { jest } from "@jest/globals";
import type { TimestamptzString } from "@prisma/orm-postgres/target/codec-types";
import { APP_CONFIG, type AppConfig } from "../src/core/config/app-config";
import { asTimestamp, asVarchar } from "../src/core/prisma/types";
import { IdentityService } from "../src/domain/identity/identity.service";
import {
  applyWhatsAppContactChange,
  parseWhatsAppContactChanges,
} from "../src/domain/whatsapp/whatsapp-contact-sync";
import { WhatsAppConnectionService } from "../src/domain/whatsapp/whatsapp-connection.service";
import { WhatsAppConversationsService } from "../src/domain/whatsapp/whatsapp-conversations.service";
import { WhatsAppInboxService } from "../src/domain/whatsapp/whatsapp-inbox.service";
import { normalizeWhatsAppEvents } from "../src/domain/whatsapp/whatsapp.service";
import {
  createTestApp,
  resetDatabase,
  type TestContext,
} from "./helpers/test-app";

const acceptedDrains: Promise<unknown>[] = [];
jest.unstable_mockModule("@prisma/compute", () => ({
  waitUntil: (promise: Promise<unknown>) => {
    acceptedDrains.push(promise);
  },
}));

async function settleAcceptedDrains(): Promise<void> {
  while (acceptedDrains.length > 0) {
    await Promise.all(acceptedDrains.splice(0));
  }
}

const WABA = "12345678901";
const NUMBER = "12345678902";
const CONTACT = "96171111111";
const OTHER = "96172222222";
const BUSINESS = "96170000000";
const contact = (
  action = "add",
  timestamp = "1700000000",
  displayName: string | null = "Synthetic Contact",
  phone = CONTACT,
) => ({
  type: "contact",
  action,
  contact: {
    phone_number: phone,
    ...(action === "remove" || displayName === null
      ? {}
      : { full_name: displayName }),
  },
  metadata: { timestamp },
});
const envelope = (
  state: unknown[],
  waba = WABA,
  phone = NUMBER,
  extra: Record<string, unknown> = {},
) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: waba,
      changes: [
        {
          field: "smb_app_state_sync",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: phone },
            state_sync: state,
            ...extra,
          },
        },
      ],
    },
  ],
});

describe("Persistent WhatsApp contact synchronization on PostgreSQL", () => {
  let ctx: TestContext;
  let inbox: WhatsAppInboxService;
  let connection: WhatsAppConnectionService;
  let conversations: WhatsAppConversationsService;
  beforeAll(async () => {
    ctx = await createTestApp();
    const config = ctx.app.get<AppConfig>(APP_CONFIG);
    config.whatsapp.appSecret = "synthetic-secret";
    config.whatsapp.webhookVerifyToken = "synthetic-verify";
    config.whatsapp.signupVerificationEnabled = false;
    inbox = ctx.app.get(WhatsAppInboxService);
    connection = ctx.app.get(WhatsAppConnectionService);
    conversations = ctx.app.get(WhatsAppConversationsService);
  });
  beforeEach(async () => {
    await settleAcceptedDrains();
    jest.restoreAllMocks();
    await resetDatabase(ctx.prisma);
    await ctx.prisma.orm.public.WhatsAppConnections.create({
      id: "primary",
      businessAccountId: WABA,
      phoneNumberId: NUMBER,
      displayPhone: `+${BUSINESS}`,
      tokenEncrypted: "synthetic-unused-token",
      coexistence: true,
      expiresAt: asTimestamp(new Date(Date.now() + 86400000)),
    });
  });
  afterAll(async () => {
    await settleAcceptedDrains();
    jest.restoreAllMocks();
    await ctx?.close();
  });
  const rows = () =>
    ctx.prisma.runtime().query(
      ctx.prisma.raw.sql`
      SELECT business_account_id,phone_number_id,contact_id,display_name::text,
        event_timestamp::text,last_event_key,removed FROM whatsapp_contacts
      ORDER BY business_account_id,phone_number_id,contact_id
    `
        .returnsRow({
          business_account_id: "pg/text@1",
          phone_number_id: "pg/text@1",
          contact_id: "pg/text@1",
          display_name: "pg/text@1",
          event_timestamp: "pg/text@1",
          last_event_key: "pg/text@1",
          removed: "pg/bool@1",
        })
        .build(),
    );
  const deliver = async (
    state: unknown[],
    waba = WABA,
    phone = NUMBER,
    extra: Record<string, unknown> = {},
  ) => {
    await inbox.accept(
      normalizeWhatsAppEvents(envelope(state, waba, phone, extra)),
    );
    await settleAcceptedDrains();
    await inbox.processPending();
  };

  it("processes an accepted contact change through its registered drain without a manual worker call", async () => {
    const processing = jest.spyOn(inbox, "processPending");
    const events = normalizeWhatsAppEvents(envelope([contact()]));
    await inbox.accept(events);
    await settleAcceptedDrains();
    expect(processing).toHaveBeenCalledTimes(1);
    expect(processing.mock.calls[0]?.[0]).toMatchObject({
      eventKeys: events.map((event) => event.eventKey),
      maxEvents: 50,
    });
    expect(await rows()).toEqual([
      expect.objectContaining({
        contact_id: CONTACT,
        display_name: "Synthetic Contact",
      }),
    ]);
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all())[0]).toMatchObject({
      status: "PROCESSED",
      attempts: 1,
    });
  });
  const requeue = async (reverse = false) => {
    // Only the existing synthetic archive is replayed through the normal worker.
    await ctx.prisma.runtime().execute(
      ctx.prisma.raw.sql`
      UPDATE whatsapp_inbox SET status='PENDING',claim_token=NULL,locked_until=NULL,
        next_attempt_at=now(),received_at=CASE WHEN ${reverse}
          THEN now()-make_interval(secs=>(payload->'value'->'state_sync'->0->'metadata'->>'timestamp')::int) ELSE received_at END
      WHERE event_type='smb_app_state_sync'
    `
        .affectedCount()
        .build(),
    );
    await inbox.processPending();
  };

  it("inserts and edits normalized contacts, including optional names", async () => {
    await deliver([contact()]);
    expect(await rows()).toEqual([
      expect.objectContaining({
        business_account_id: WABA,
        phone_number_id: NUMBER,
        contact_id: CONTACT,
        display_name: "Synthetic Contact",
        event_timestamp: "1700000000",
        removed: false,
      }),
    ]);
    await deliver([
      contact("add", "1700000001", "Synthetic Edited", `+${CONTACT}`),
      {
        ...contact("add", "1700000001", null, OTHER),
        contact: { phone_number: OTHER, first_name: "  Synthetic First  " },
      },
    ]);
    expect(await rows()).toEqual([
      expect.objectContaining({
        contact_id: CONTACT,
        display_name: "Synthetic Edited",
      }),
      expect.objectContaining({
        contact_id: OTHER,
        display_name: "Synthetic First",
      }),
    ]);
    await deliver([contact("add", "1700000002", null)]);
    expect((await rows())[0]?.display_name).toBeNull();
    expect(
      (await connection.getStatus()).connection?.sync?.contacts,
    ).toMatchObject({
      status: "RECEIVING",
      materialization: "ACTIVE",
      validatedContacts: 1,
      invalidContacts: 0,
    });
  });

  it("clears names on removal, retains tombstones and ignores older events", async () => {
    await deliver([contact("add", "1700000002")]);
    await deliver([contact("add", "1700000001", "Synthetic Older")]);
    expect((await rows())[0]?.display_name).toBe("Synthetic Contact");
    await deliver([contact("remove", "1700000003")]);
    const removed = await rows();
    expect(removed[0]).toMatchObject({ removed: true, display_name: null });
    await deliver([contact("add", "1700000002", "Synthetic Late")]);
    expect(await rows()).toEqual(removed);
    expect(await ctx.prisma.orm.public.WhatsAppInbox.all()).toHaveLength(4);
    await deliver([contact("add", "1700000004", "Synthetic Reactivated")]);
    expect((await rows())[0]).toMatchObject({
      removed: false,
      display_name: "Synthetic Reactivated",
      event_timestamp: "1700000004",
    });
  });

  it("deduplicates concurrent delivery and safe archive replay in reversed arrival order", async () => {
    const initial = normalizeWhatsAppEvents(envelope([contact()]));
    await Promise.all([inbox.accept(initial), inbox.accept(initial)]);
    await settleAcceptedDrains();
    await Promise.all([inbox.processPending(), inbox.processPending()]);
    expect(await rows()).toHaveLength(1);
    expect(await ctx.prisma.orm.public.WhatsAppInbox.all()).toHaveLength(1);
    await deliver([contact("add", "1700000001", "Synthetic Latest")]);
    await deliver([contact("remove", "1700000002")]);
    const expected = await rows();
    const archive = async () =>
      (await ctx.prisma.orm.public.WhatsAppInbox.all())
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((e) => e.payload);
    const archived = await archive();
    await requeue();
    await requeue(true);
    expect(await rows()).toEqual(expected);
    expect(await archive()).toEqual(archived);
    expect(await ctx.prisma.orm.public.WhatsAppInbox.all()).toHaveLength(3);
  });

  it.each([false, true])(
    "uses the pure reducer for equal-second conflicts in reverse order %s",
    async (reverse) => {
      const operations = [
        contact("add", "1700000000", "Synthetic Alpha"),
        contact("add", "1700000000", "Synthetic Beta"),
      ];
      const changes = parseWhatsAppContactChanges({
        state_sync: operations,
      }).changes;
      const expected = applyWhatsAppContactChange(
        applyWhatsAppContactChange(null, changes[0]!),
        changes[1]!,
      );
      for (const operation of reverse ? [...operations].reverse() : operations)
        await deliver([operation]);
      expect((await rows())[0]).toMatchObject({
        display_name: expected.displayName,
        last_event_key: expected.eventKey,
      });
      const remove = contact("remove", "1700000000");
      const tiedAdd = contact("add", "1700000000", "Synthetic Tied");
      await deliver(reverse ? [remove, tiedAdd] : [tiedAdd, remove]);
      expect((await rows())[0]).toMatchObject({
        removed: true,
        display_name: null,
      });
    },
  );

  it("serializes concurrent batches for the same new contact without losing newer state", async () => {
    await Promise.all([
      inbox.accept(
        normalizeWhatsAppEvents(
          envelope([contact("add", "1700000000", "Synthetic Older")]),
        ),
      ),
      inbox.accept(
        normalizeWhatsAppEvents(
          envelope([contact("add", "1700000002", "Synthetic Newer")]),
        ),
      ),
      inbox.accept(
        normalizeWhatsAppEvents(envelope([contact("remove", "1700000001")])),
      ),
    ]);
    await settleAcceptedDrains();
    await Promise.all([inbox.processPending(), inbox.processPending()]);
    expect(await rows()).toEqual([
      expect.objectContaining({
        contact_id: CONTACT,
        display_name: "Synthetic Newer",
        event_timestamp: "1700000002",
        removed: false,
      }),
    ]);
    expect(
      (await ctx.prisma.orm.public.WhatsAppInbox.all()).every(
        (e) => e.status === "PROCESSED",
      ),
    ).toBe(true);
  });

  it("keeps other WABA and business-phone directories isolated and archives ignored events", async () => {
    await ctx.prisma.runtime().execute(
      ctx.prisma.raw.sql`
      INSERT INTO whatsapp_contacts(business_account_id,phone_number_id,contact_id,
        display_name,event_timestamp,last_event_key,removed) VALUES
        ('99999999991',${NUMBER},${CONTACT},'Synthetic Other WABA',1700000000,'synthetic-other-waba',false),
        (${WABA},'99999999992',${CONTACT},'Synthetic Other Phone',1700000000,'synthetic-other-phone',false)
    `
        .affectedCount()
        .build(),
    );
    await deliver([contact()]);
    const expected = await rows();
    await deliver([contact("remove", "1700000001")], "99999999991");
    await deliver([contact("remove", "1700000001")], WABA, "99999999992");
    expect(await rows()).toEqual(expected);
    expect(
      (await ctx.prisma.orm.public.WhatsAppInbox.all()).filter(
        (e) => e.status === "IGNORED",
      ),
    ).toHaveLength(2);
    expect(await rows()).toHaveLength(3);
  });

  it("preserves valid records under invalid operations and reports partial batch diagnostics", async () => {
    await deliver([contact()]);
    await deliver([
      contact("add", "1700000001", "Synthetic Valid", OTHER),
      contact("update", "1700000009", "Synthetic Invalid"),
      {
        ...contact("remove", "1700000009"),
        metadata: { timestamp: 1700000009 },
      },
      { ...contact(), contact: { phone_number: Number(CONTACT) } },
      contact("remove", "253402300800"),
      null,
    ]);
    expect(await rows()).toEqual([
      expect.objectContaining({
        contact_id: CONTACT,
        display_name: "Synthetic Contact",
        removed: false,
      }),
      expect.objectContaining({
        contact_id: OTHER,
        display_name: "Synthetic Valid",
        removed: false,
      }),
    ]);
    expect(
      (await connection.getStatus()).connection?.sync?.contacts,
    ).toMatchObject({
      materialization: "ACTIVE",
      validatedContacts: 1,
      invalidContacts: 5,
    });
    expect(
      (await ctx.prisma.orm.public.WhatsAppInbox.all()).some(
        (e) =>
          e.status === "PROCESSED" && e.lastError === "INVALID_CONTACT_ITEMS",
      ),
    ).toBe(true);
  });

  it("rolls back contact batches, sync progress and processing outcome on failure, then recovers", async () => {
    await deliver([contact()]);
    const previous = await rows();
    const sync = (await connection.getStatus()).connection?.sync;
    jest
      .spyOn(connection, "processChange")
      .mockRejectedValueOnce(
        new Error("synthetic database failure with private contact data"),
      );
    await inbox.accept(
      normalizeWhatsAppEvents(
        envelope([
          contact("add", "1700000001", "Synthetic Edited"),
          contact("add", "1700000001", "Synthetic New", OTHER),
        ]),
      ),
    );
    await settleAcceptedDrains();
    await inbox.processPending();
    expect(await rows()).toEqual(previous);
    expect((await connection.getStatus()).connection?.sync).toEqual(sync);
    const failed = (await ctx.prisma.orm.public.WhatsAppInbox.all()).find(
      (e) => e.status === "PENDING",
    );
    expect(failed).toMatchObject({
      attempts: 1,
      lastError: "PROCESSING_FAILED",
      processedAt: null,
      claimToken: null,
    });
    expect(new Date(failed!.nextAttemptAt).getTime()).toBeGreaterThan(
      Date.now(),
    );
    await ctx.prisma.runtime().execute(
      ctx.prisma.raw.sql`
      UPDATE whatsapp_inbox SET status='PROCESSING',locked_until=now()-interval '1 minute'
      WHERE id=${failed!.id}::uuid
    `
        .affectedCount()
        .build(),
    );
    await inbox.processPending();
    expect(await rows()).toEqual([
      expect.objectContaining({
        contact_id: CONTACT,
        display_name: "Synthetic Edited",
      }),
      expect.objectContaining({
        contact_id: OTHER,
        display_name: "Synthetic New",
      }),
    ]);
    expect(
      (await ctx.prisma.orm.public.WhatsAppInbox.all()).find(
        (e) => e.id === failed!.id,
      ),
    ).toMatchObject({
      status: "PROCESSED",
      attempts: 2,
      lastError: null,
    });
  });

  it("prevents a stale claim from writing or marking a replacement worker's event processed", async () => {
    // Keep this event pending so the manual recovery call below can exercise
    // replacement ownership after the automatic drain has settled.
    const automatic = jest
      .spyOn(inbox, "processPending")
      .mockResolvedValueOnce(undefined);
    await inbox.accept(normalizeWhatsAppEvents(envelope([contact()])));
    await settleAcceptedDrains();
    automatic.mockRestore();
    const runTransaction = ctx.prisma.runInTransaction.bind(ctx.prisma);
    jest
      .spyOn(ctx.prisma, "runInTransaction")
      .mockImplementationOnce(async (fn) => {
        await ctx.prisma.runtime().execute(
          ctx.prisma.raw.sql`
        UPDATE whatsapp_inbox SET claim_token=gen_random_uuid() WHERE status='PROCESSING'
      `
            .affectedCount()
            .build(),
        );
        return runTransaction(fn);
      });
    await inbox.processPending();
    expect(await rows()).toEqual([]);
    expect(
      (await connection.getStatus()).connection?.sync?.contacts,
    ).toBeUndefined();
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all())[0]).toMatchObject({
      status: "PROCESSING",
      processedAt: null,
    });
    jest.restoreAllMocks();
    await ctx.prisma
      .runtime()
      .execute(
        ctx.prisma.raw
          .sql`UPDATE whatsapp_inbox SET locked_until=now()-interval '1 minute'`
          .affectedCount()
          .build(),
      );
    await inbox.processPending();
    expect(await rows()).toHaveLength(1);
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all())[0]).toMatchObject({
      status: "PROCESSED",
      attempts: 2,
    });
  });

  it("does not mutate members, verification, membership or sending state", async () => {
    const user = await ctx.prisma.orm.public.Users.create({
      role: "MEMBER",
      firstName: asVarchar<80>("Synthetic"),
      fatherName: asVarchar<80>("Member"),
      familyName: asVarchar<80>("Unchanged"),
      phone: asVarchar<32>(`+${CONTACT}`),
      phoneNormalized: asVarchar<20>(`+${CONTACT}`),
      updatedAt: asTimestamp(new Date()),
    });
    const member = await ctx.prisma.orm.public.Members.create({
      userId: user.id,
      note: "Synthetic member note",
      updatedAt: asTimestamp(new Date()),
    });
    const plan = await ctx.prisma.orm.public.MembershipPlans.create({
      name: { en: "Synthetic Plan", ar: "خطة اختبار" },
      description: { en: "", ar: "" },
      period: "MONTHLY",
      durationDays: 30,
      priceMinor: 5500n,
      currencyCode: asVarchar<3>("USD"),
      entitlementMode: "NONE",
      benefits: [],
      limitations: [],
      status: "PUBLISHED",
      updatedAt: asTimestamp(new Date()),
    });
    const subscription = await ctx.prisma.orm.public.Subscriptions.create({
      memberId: member.id,
      planId: plan.id,
      planNameSnapshot: plan.name,
      priceAtPurchaseMinor: 5500n,
      currencyAtPurchaseCode: asVarchar<3>("USD"),
      durationDaysAtPurchase: 30,
      entitlementSnapshot: {},
      status: "ACTIVE",
      startsAt: asTimestamp<TimestamptzString<6>>(new Date()),
      endsAt: asTimestamp<TimestamptzString<6>>(
        new Date(Date.now() + 30 * 86400000),
      ),
      updatedAt: asTimestamp(new Date()),
    });
    const identity = jest.spyOn(
      ctx.app.get(IdentityService),
      "completeWhatsAppSignup",
    );
    await deliver([contact("add", "1700000000", "Synthetic Different Name")]);
    await deliver([contact("remove", "1700000001")]);
    await requeue();
    expect(
      await ctx.prisma.orm.public.Users.where({ id: user.id }).first(),
    ).toEqual(user);
    expect(identity).not.toHaveBeenCalled();
    expect(
      await ctx.prisma.orm.public.Members.where({ id: member.id }).first(),
    ).toEqual(member);
    expect(
      await ctx.prisma.orm.public.Subscriptions.where({
        id: subscription.id,
      }).first(),
    ).toEqual(subscription);
    expect(await ctx.prisma.orm.public.Attendance.all()).toEqual([]);
    expect(await ctx.prisma.orm.public.Payments.all()).toEqual([]);
    expect(await ctx.prisma.orm.public.WhatsAppOutbox.all()).toEqual([]);
  });

  it("uses active directory names as a conversation fallback without inventing messages or members", async () => {
    await deliver([
      contact(),
      contact("add", "1700000000", "Synthetic Address Book Only", OTHER),
    ]);
    expect((await conversations.conversations({})).items).toEqual([]);
    const events = normalizeWhatsAppEvents({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA,
          changes: [
            {
              field: "smb_message_echoes",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: NUMBER },
                message_echoes: [
                  {
                    from: BUSINESS,
                    to: CONTACT,
                    id: "wamid.synthetic",
                    timestamp: "1700000000",
                    type: "text",
                    text: { body: "Synthetic message" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    await inbox.accept(events);
    await settleAcceptedDrains();
    await inbox.processPending();
    expect((await conversations.conversations({})).items).toEqual([
      expect.objectContaining({
        contactId: CONTACT,
        displayName: "Synthetic Contact",
      }),
    ]);
    await deliver([contact("remove", "1700000001")]);
    expect(
      (await conversations.conversations({})).items[0]?.displayName,
    ).toBeNull();
    expect((await conversations.messages(CONTACT, {})).items[0]?.content).toBe(
      "Synthetic message",
    );
    expect(await ctx.prisma.orm.public.Members.all()).toEqual([]);
  });
});
