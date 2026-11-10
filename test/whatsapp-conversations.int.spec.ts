import { jest } from "@jest/globals";
import request from "supertest";
import { SessionService } from "../src/core/auth/session.service";
import { APP_CONFIG, type AppConfig } from "../src/core/config/app-config";
import { asTimestamp, asVarchar } from "../src/core/prisma/types";
import { WhatsAppInboxService } from "../src/domain/whatsapp/whatsapp-inbox.service";
import { WhatsAppConversationsService } from "../src/domain/whatsapp/whatsapp-conversations.service";
import { WhatsAppConnectionService } from "../src/domain/whatsapp/whatsapp-connection.service";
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
const BUSINESS = "96170000000";
const echo = (id: string, timestamp = "1700000000", to = CONTACT) => ({
  from: BUSINESS,
  to,
  id,
  timestamp,
  type: "text",
  text: { body: `Synthetic ${id}` },
});
const change = (
  field: string,
  body: Record<string, unknown>,
  phone = NUMBER,
) => ({
  field,
  value: {
    messaging_product: "whatsapp",
    metadata: { phone_number_id: phone },
    ...body,
  },
});
const envelope = (changes: Record<string, unknown>[], waba = WABA) => ({
  object: "whatsapp_business_account",
  entry: [{ id: waba, changes }],
});

describe("Protected Coexistence conversation read model on PostgreSQL", () => {
  let ctx: TestContext;
  let inbox: WhatsAppInboxService;
  let conversations: WhatsAppConversationsService;
  let connection: WhatsAppConnectionService;
  beforeAll(async () => {
    ctx = await createTestApp();
    const config = ctx.app.get<AppConfig>(APP_CONFIG);
    config.jobs.enabled = false;
    config.whatsapp.appSecret = "synthetic-secret";
    config.whatsapp.webhookVerifyToken = "synthetic-verify";
    config.whatsapp.signupVerificationEnabled = false;
    inbox = ctx.app.get(WhatsAppInboxService);
    conversations = ctx.app.get(WhatsAppConversationsService);
    connection = ctx.app.get(WhatsAppConnectionService);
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
  async function deliver(changes: Record<string, unknown>[], waba = WABA) {
    await inbox.accept(normalizeWhatsAppEvents(envelope(changes, waba)));
    // A manual drain skips rows already claimed by acceptance's asynchronous
    // worker. Wait for that registered work before draining any remaining rows.
    await settleAcceptedDrains();
    await inbox.processPending();
  }
  const history = () => conversations.messages(CONTACT, { pageSize: 50 });

  it("digests valid batched text/media echoes and missing optional content after worker processing", async () => {
    await inbox.accept(
      normalizeWhatsAppEvents(
        envelope([
          change("smb_message_echoes", {
            message_echoes: [
              echo("wamid.text"),
              {
                ...echo("wamid.image"),
                type: "image",
                image: { caption: "Synthetic caption", id: "private-media-id" },
              },
              { ...echo("wamid.audio"), type: "audio" },
            ],
          }),
        ]),
      ),
    );
    expect((await history()).items).toEqual([]);
    await inbox.processPending();
    const result = await history();
    expect(result.total).toBe(3);
    expect(result.items.find((m) => m.id === "wamid.text")).toMatchObject({
      source: "BUSINESS_APP",
      direction: "OUTBOUND",
      content: "Synthetic wamid.text",
    });
    expect(result.items.find((m) => m.id === "wamid.image")?.content).toBe(
      "Synthetic caption",
    );
    expect(
      result.items.find((m) => m.id === "wamid.audio")?.content,
    ).toBeNull();
    expect(JSON.stringify(result)).not.toContain("private-media-id");
  });

  it("deduplicates concurrent envelopes and duplicate message ids across different batches", async () => {
    const events = normalizeWhatsAppEvents(
      envelope([
        change("smb_message_echoes", { message_echoes: [echo("wamid.once")] }),
      ]),
    );
    await Promise.all([inbox.accept(events), inbox.accept(events)]);
    await Promise.all([inbox.processPending(), inbox.processPending()]);
    await deliver([
      change("smb_message_echoes", {
        message_echoes: [echo("wamid.once"), echo("wamid.another")],
      }),
    ]);
    expect((await history()).total).toBe(2);
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all()).length).toBe(2);
  });

  it("combines inbound Cloud API and Business App messages in chronological bounded pages", async () => {
    await deliver([
      change("smb_message_echoes", {
        message_echoes: [
          echo("wamid.late", "1700000003"),
          echo("wamid.early", "1700000001"),
        ],
      }),
    ]);
    await deliver([
      change("messages", {
        contacts: [{ wa_id: CONTACT, profile: { name: "Synthetic Contact" } }],
        messages: [
          {
            from: CONTACT,
            id: "wamid.middle",
            timestamp: "1700000002",
            type: "text",
            text: { body: "Synthetic incoming" },
          },
        ],
      }),
    ]);
    const first = await conversations.messages(CONTACT, {
      page: 1,
      pageSize: 2,
    });
    expect(first.items.map((m) => m.id)).toEqual([
      "wamid.early",
      "wamid.middle",
    ]);
    expect(first).toMatchObject({ total: 3, hasMore: true });
    expect(
      (await conversations.messages(CONTACT, { page: 2, pageSize: 2 })).items[0]
        ?.id,
    ).toBe("wamid.late");
    expect((await conversations.conversations({})).items[0]).toMatchObject({
      displayName: "Synthetic Contact",
      lastMessageSource: "BUSINESS_APP",
    });
  });

  it.each([true, false])(
    "merges an authoritative Cloud API send %s before/after its echo without duplication",
    async (cloudFirst) => {
      const cloud = async () =>
        ctx.prisma.runtime().execute(
          ctx.prisma.raw.sql`
      INSERT INTO whatsapp_outbox(id,dedupe_key,kind,recipient,parameters,status,message_id,sent_at)
      VALUES (gen_random_uuid(),'synthetic-send','verification',${`+${CONTACT}`},'{"text":"Synthetic Cloud reply"}'::jsonb,'SENT','wamid.shared',to_timestamp(1700000000))
    `
            .affectedCount()
            .build(),
        );
      if (cloudFirst) await cloud();
      await deliver([
        change("smb_message_echoes", {
          message_echoes: [echo("wamid.shared")],
        }),
      ]);
      if (!cloudFirst) await cloud();
      const result = await history();
      expect(result.total).toBe(1);
      expect(result.items[0]).toMatchObject({
        source: "CLOUD_API",
        content: "Synthetic Cloud reply",
      });
    },
  );

  it("archives malformed items and wrong WABA/phone events without exposing them", async () => {
    await deliver([
      change("smb_message_echoes", {
        message_echoes: [
          echo("wamid.valid"),
          { ...echo("wamid.bad"), to: "not-a-phone" },
          { ...echo("wamid.bad-time"), timestamp: "999999999999" },
          { ...echo("wamid.bad-from"), from: CONTACT },
          {
            ...echo("wamid.numeric"),
            id: 123,
            from: Number(BUSINESS),
            to: Number(CONTACT),
            timestamp: 1700000000,
          },
        ],
      }),
    ]);
    await deliver(
      [
        change("smb_message_echoes", {
          message_echoes: [echo("wamid.other-waba")],
        }),
      ],
      "99999999999",
    );
    await deliver([
      change(
        "smb_message_echoes",
        { message_echoes: [echo("wamid.other-phone")] },
        "99999999998",
      ),
    ]);
    await deliver([
      { field: "smb_app_state_sync", value: { state_sync: [], progress: 100 } },
    ]);
    expect((await history()).items.map((m) => m.id)).toEqual(["wamid.valid"]);
    expect(
      (await ctx.prisma.orm.public.WhatsAppInbox.all()).find(
        (e) => e.lastError === "INVALID_ECHO_ITEMS",
      ),
    ).toBeDefined();
    expect(
      (await connection.getStatus()).connection?.sync?.contacts,
    ).toBeUndefined();
  });

  it("applies incoming edits/revokes even when the original arrives later, without crossing contacts", async () => {
    await deliver([
      change("messages", {
        messages: [
          {
            from: CONTACT,
            id: "wamid.edit",
            timestamp: "1700000002",
            type: "edit",
            edit: {
              original_message_id: "wamid.original",
              message: { type: "text", text: { body: "Synthetic edited" } },
            },
          },
        ],
      }),
    ]);
    await deliver([
      change("messages", {
        messages: [
          {
            from: CONTACT,
            id: "wamid.original",
            timestamp: "1700000001",
            type: "text",
            text: { body: "Synthetic old" },
          },
        ],
      }),
    ]);
    expect((await history()).items[0]?.content).toBe("Synthetic edited");
    await deliver([
      change("messages", {
        messages: [
          {
            from: "96172222222",
            id: "wamid.other-revoke",
            timestamp: "1700000003",
            type: "revoke",
            revoke: { original_message_id: "wamid.original" },
          },
        ],
      }),
    ]);
    expect((await history()).items[0]?.content).toBe("Synthetic edited");
    await deliver([
      change("messages", {
        messages: [
          {
            from: CONTACT,
            id: "wamid.revoke",
            timestamp: "1700000004",
            type: "revoke",
            revoke: { original_message_id: "wamid.original" },
          },
        ],
      }),
    ]);
    expect((await history()).items[0]).toMatchObject({
      type: "revoked",
      content: null,
      timestamp: "2023-11-14T22:13:21.000Z",
    });
  });

  it("recovers an expired claim and retries failed processing without losing the archive", async () => {
    await inbox.accept(
      normalizeWhatsAppEvents(
        envelope([
          change("smb_message_echoes", {
            message_echoes: [echo("wamid.retry")],
          }),
        ]),
      ),
    );
    jest
      .spyOn(connection, "processChange")
      .mockRejectedValueOnce(new Error("synthetic DB failure"));
    await inbox.processPending();
    expect((await history()).items).toEqual([]);
    await ctx.prisma.runtime().execute(
      ctx.prisma.raw.sql`
      UPDATE whatsapp_inbox SET status='PROCESSING',locked_until=now()-interval '1 minute'
    `
        .affectedCount()
        .build(),
    );
    await inbox.processPending();
    expect((await history()).total).toBe(1);
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all())[0]).toMatchObject({
      status: "PROCESSED",
      attempts: 2,
    });
  });

  it("keeps revoked content hidden under malformed later edits and equal-second conflicts", async () => {
    const incoming = (
      id: string,
      timestamp: string,
      type: string,
      extra: Record<string, unknown>,
    ) => ({ from: CONTACT, id, timestamp, type, ...extra });
    await deliver([
      change("messages", {
        messages: [
          incoming("wamid.revision-base", "1700000000", "text", {
            text: { body: "Synthetic removed content" },
          }),
          incoming("wamid.aa-revoke", "1700000002", "revoke", {
            revoke: { original_message_id: "wamid.revision-base" },
          }),
          incoming("wamid.zz-edit", "1700000002", "edit", {
            edit: {
              original_message_id: "wamid.revision-base",
              message: { type: "text", text: { body: "Synthetic tied edit" } },
            },
          }),
          incoming("wamid.invalid-edit", "1700000003", "edit", {
            edit: {
              original_message_id: "wamid.revision-base",
              message: { type: 123 },
            },
          }),
        ],
      }),
    ]);
    expect((await history()).items[0]).toMatchObject({
      type: "revoked",
      content: null,
    });
  });

  it("rolls back the entire acceptance batch when a later event cannot persist", async () => {
    const events = normalizeWhatsAppEvents(
      envelope([
        change("smb_message_echoes", {
          message_echoes: [echo("wamid.rollback")],
        }),
      ]),
    );
    const invalid = {
      ...events[0]!,
      eventKey: "synthetic-storage-failure",
      payload: { impossibleJson: 1n },
    };
    await expect(inbox.accept([...events, invalid])).rejects.toThrow();
    expect((await ctx.prisma.orm.public.WhatsAppInbox.all()).length).toBe(0);
  });

  it("does not overwrite a member profile or fabricate contact completion across contact batches and retry", async () => {
    const member = await ctx.prisma.orm.public.Users.create({
      role: "MEMBER",
      firstName: asVarchar<80>("Synthetic"),
      fatherName: asVarchar<80>("Member"),
      familyName: asVarchar<80>("Unchanged"),
      phone: asVarchar<32>(`+${CONTACT}`),
      phoneNormalized: asVarchar<20>(`+${CONTACT}`),
      updatedAt: asTimestamp(new Date()),
    });
    const contact = (action: string, timestamp: string) => ({
      type: "contact",
      action,
      contact: {
        phone_number: CONTACT,
        ...(action === "add" ? { full_name: "Synthetic WhatsApp Name" } : {}),
      },
      metadata: { timestamp },
    });
    const initial = change("smb_app_state_sync", {
      state_sync: [contact("add", "1700000000"), contact("add", "1700000001")],
      progress: 100,
    });
    await deliver([initial]);
    await deliver([
      initial,
      change("smb_app_state_sync", {
        state_sync: [contact("remove", "1700000002")],
      }),
    ]);
    expect(
      (await ctx.prisma.orm.public.Users.where({ id: member.id }).first())
        ?.familyName,
    ).toBe("Unchanged");
    expect(
      (await connection.getStatus()).connection?.sync?.contacts,
    ).toMatchObject({
      status: "RECEIVING",
      materialization: "ACTIVE",
      batches: 2,
    });
  });

  it("protects admin reads and rejects invalid pagination and contact identifiers", async () => {
    const path = "/api/v1/admin/whatsapp/conversations";
    expect((await request(ctx.app.getHttpServer()).get(path)).status).toBe(401);
    const user = await ctx.prisma.orm.public.Users.create({
      role: "ADMIN",
      firstName: asVarchar<80>("Synthetic"),
      fatherName: asVarchar<80>("Admin"),
      familyName: asVarchar<80>("Test"),
      phone: asVarchar<32>("+96173333333"),
      phoneNormalized: asVarchar<20>("+96173333333"),
      updatedAt: asTimestamp(new Date()),
    });
    const config = ctx.app.get<AppConfig>(APP_CONFIG);
    const sessions = ctx.app.get(SessionService);
    const adminToken = await sessions.create(user.id, "ADMIN");
    const cookie = `${config.cookies.adminName}=${adminToken}`;
    const result = await request(ctx.app.getHttpServer())
      .get(path)
      .set("Cookie", cookie);
    expect(result.status).toBe(200);
    expect(result.headers["cache-control"]).toContain("no-store");
    const status = await request(ctx.app.getHttpServer())
      .get("/api/v1/admin/whatsapp")
      .set("Cookie", cookie);
    expect(status.status).toBe(200);
    expect(status.headers["cache-control"]).toContain("no-store");
    expect(
      (
        await request(ctx.app.getHttpServer())
          .get(`${path}?pageSize=101`)
          .set("Cookie", cookie)
      ).status,
    ).toBe(422);
    expect(
      (
        await request(ctx.app.getHttpServer())
          .get(`${path}?page=100001`)
          .set("Cookie", cookie)
      ).status,
    ).toBe(422);
    expect(
      (
        await request(ctx.app.getHttpServer())
          .get(`${path}/invalid/messages`)
          .set("Cookie", cookie)
      ).status,
    ).toBe(422);
    await ctx.prisma.orm.public.Users.where({ id: user.id }).update({
      role: "MEMBER",
    });
    expect(
      (await request(ctx.app.getHttpServer()).get(path).set("Cookie", cookie))
        .status,
    ).toBe(403);
  });
});
