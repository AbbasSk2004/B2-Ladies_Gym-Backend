import { jest } from "@jest/globals";
import { createHmac } from "node:crypto";
import request from "supertest";
import { SessionService } from "../src/core/auth/session.service";
import { APP_CONFIG, type AppConfig } from "../src/core/config/app-config";
import type { PrismaService } from "../src/core/prisma/prisma.service";
import { asTimestamp } from "../src/core/prisma/types";
import type { TimestamptzString } from "@prisma/orm-postgres/target/codec-types";
import { IdentityService } from "../src/domain/identity/identity.service";
import { WhatsAppInboxService } from "../src/domain/whatsapp/whatsapp-inbox.service";
import { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import {
  createTestApp,
  resetDatabase,
  CSRF_HEADERS,
  type TestContext,
} from "./helpers/test-app";

const API = "/api/v1";
const WEBHOOK = "/api/whatsapp/webhook";
const SECRET = "inbox-signup-test-secret";
const WABA = "12345678901";
const NUMBER = "12345678902";
const PHONE = "+96171111111";

interface PendingVerification {
  reference: string;
  pollToken: string;
  expiresAt: string;
  whatsappUrl: string;
}

function message(
  body: string,
  id = "wamid.test-signup",
  from = PHONE.slice(1),
) {
  return {
    from,
    id,
    timestamp: String(Math.floor(Date.now() / 1000)),
    type: "text",
    text: { body },
  };
}

function messagesChange(
  messages: ReturnType<typeof message>[],
  statuses: Record<string, unknown>[] = [],
) {
  return {
    field: "messages",
    value: {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: NUMBER },
      contacts: [
        { wa_id: PHONE.slice(1), profile: { name: "Sarah Elias Khoury" } },
      ],
      ...(messages.length ? { messages } : {}),
      ...(statuses.length ? { statuses } : {}),
    },
  };
}

function envelope(changes: Record<string, unknown>[], wabaId = WABA) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes }],
  };
}

describe("durable WhatsApp inbox and existing member signup", () => {
  let ctx: TestContext;
  let config: AppConfig;
  let inbox: WhatsAppInboxService;
  let identity: IdentityService;

  beforeAll(async () => {
    ctx = await createTestApp();
    config = ctx.app.get<AppConfig>(APP_CONFIG);
    config.jobs.enabled = false;
    inbox = ctx.app.get(WhatsAppInboxService);
    identity = ctx.app.get(IdentityService);
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase(ctx.prisma);
    await ctx.prisma.runtime().execute(
      ctx.prisma.raw.sql`
      TRUNCATE whatsapp_inbox, whatsapp_connections, pending_signups, whatsapp_outbox, whatsapp_signup_attempts
    `
        .affectedCount()
        .build(),
    );
    config.whatsapp.appSecret = SECRET;
    config.whatsapp.webhookVerifyToken = "test-verify-token";
    config.whatsapp.signupVerificationEnabled = true;
    config.whatsapp.automationsEnabled = false;
    await ctx.prisma.orm.public.WhatsAppConnections.create({
      id: "primary",
      businessAccountId: WABA,
      phoneNumberId: NUMBER,
      displayPhone: "+96170000000",
      tokenEncrypted: "dummy-token-never-used-in-test",
      coexistence: true,
      expiresAt: asTimestamp<TimestamptzString<6>>(
        new Date(Date.now() + 86_400_000),
      ),
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    config.whatsapp.signupVerificationEnabled = false;
    await ctx?.close();
  });

  const memberUsers = () =>
    ctx.prisma.orm.public.Users.where({ role: "MEMBER" }).all();
  const storedEvents = () => ctx.prisma.orm.public.WhatsAppInbox.all();

  async function signup(): Promise<PendingVerification> {
    const response = await request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup`)
      .set(CSRF_HEADERS)
      .send({
        firstName: "Sarah",
        fatherName: "Elias",
        familyName: "Khoury",
        phone: PHONE,
        password: "MemberPass!123",
        confirmPassword: "MemberPass!123",
      });
    expect(response.status).toBe(201);
    expect(response.headers["set-cookie"]).toBeUndefined();
    const verification = response.body.verification as PendingVerification;
    expect(verification.reference).toMatch(/^GYM-VERIFY-[A-F0-9]{24}$/);
    expect(verification.pollToken).toMatch(/^[a-f0-9]{64}$/);
    expect(new URL(verification.whatsappUrl).searchParams.get("text")).toBe(
      verification.reference,
    );
    expect((await memberUsers()).length).toBe(0);
    expect((await ctx.prisma.orm.public.Sessions.all()).length).toBe(0);
    return verification;
  }

  function deliver(payload: ReturnType<typeof envelope>) {
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    return request(ctx.app.getHttpServer())
      .post(WEBHOOK)
      .type("application/json")
      .set("x-hub-signature-256", signature)
      .send(body);
  }

  function poll(pollToken: string) {
    return request(ctx.app.getHttpServer())
      .post(`${API}/auth/signup/verification`)
      .set(CSRF_HEADERS)
      .send({ pollToken });
  }

  async function verify(pending: PendingVerification): Promise<string[]> {
    expect(
      (await deliver(envelope([messagesChange([message(pending.reference)])])))
        .status,
    ).toBe(200);
    await inbox.processPending();
    const response = await poll(pending.pollToken);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "verified" });
    return response.headers["set-cookie"] as unknown as string[];
  }

  it("persists before acknowledging, verifies only after processing, and creates one existing session without a birthday", async () => {
    const pending = await signup();
    const before = await poll(pending.pollToken);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ status: "pending" });
    expect(before.headers["set-cookie"]).toBeUndefined();
    const payload = envelope([messagesChange([message(pending.reference)])]);
    expect((await deliver(payload)).status).toBe(200);
    expect((await storedEvents()).map((event) => event.status)).toEqual([
      "PENDING",
    ]);
    expect(await memberUsers()).toEqual([]);
    await inbox.processPending();
    expect((await memberUsers()).length).toBe(1);
    const member = (await ctx.prisma.orm.public.Members.all())[0]!;
    expect(member.birthDate).toBeNull();
    expect(member.birthYear).toBeNull();
    expect((await ctx.prisma.orm.public.Credentials.all()).length).toBe(1);
    const completed = (await ctx.prisma.orm.public.PendingSignups.all())[0]!;
    expect(completed.consumedAt).not.toBeNull();
    expect(completed.prepared).toEqual({});
    const first = await poll(pending.pollToken);
    expect(first.body).toEqual({ status: "verified" });
    expect(first.headers["set-cookie"]).toBeDefined();
    const second = await poll(pending.pollToken);
    expect(second.body).toEqual({ status: "expired" });
    expect(second.headers["set-cookie"]).toBeUndefined();
    expect((await ctx.prisma.orm.public.Sessions.all()).length).toBe(1);
  });

  it("uses the actual sender rather than the profile name and rejects bad references", async () => {
    const pending = await signup();
    expect(
      (
        await deliver(
          envelope([
            messagesChange([
              message(pending.reference, "wamid.wrong-sender", "96172222222"),
            ]),
          ]),
        )
      ).status,
    ).toBe(200);
    await inbox.processPending();
    expect(await memberUsers()).toEqual([]);
    expect(
      await identity.completeWhatsAppSignup(PHONE, "GYM-VERIFY-INVALID"),
    ).toBe(false);
    expect(
      await identity.completeWhatsAppSignup(
        PHONE,
        "GYM-VERIFY-FFFFFFFFFFFFFFFFFFFFFFFF",
      ),
    ).toBe(false);
    expect((await poll(pending.pollToken)).body).toEqual({ status: "pending" });
    expect(
      await identity.completeWhatsAppSignup(
        "71 111 111",
        pending.reference.toLowerCase(),
      ),
    ).toBe(true);
    expect(
      await identity.completeWhatsAppSignup(PHONE, pending.reference),
    ).toBe(false);
    expect((await memberUsers()).length).toBe(1);
  });

  it("never verifies an expired reference", async () => {
    const pending = await signup();
    const stored = (await ctx.prisma.orm.public.PendingSignups.all())[0]!;
    await ctx.prisma.orm.public.PendingSignups.where({ id: stored.id }).update({
      expiresAt: asTimestamp<TimestamptzString<6>>(new Date(Date.now() - 1000)),
    });
    expect(
      (await deliver(envelope([messagesChange([message(pending.reference)])])))
        .status,
    ).toBe(200);
    await inbox.processPending();
    expect(await memberUsers()).toEqual([]);
    expect((await poll(pending.pollToken)).body).toEqual({ status: "expired" });
  });

  it("deduplicates repeated deliveries and serializes two live messages consuming the same reference", async () => {
    const pending = await signup();
    const first = envelope([
      messagesChange([message(pending.reference, "wamid.concurrent-one")]),
    ]);
    const second = envelope([
      messagesChange([message(pending.reference, "wamid.concurrent-two")]),
    ]);
    const replies = await Promise.all([
      deliver(first),
      deliver(first),
      deliver(second),
    ]);
    expect(replies.map((response) => response.status)).toEqual([200, 200, 200]);
    expect((await storedEvents()).length).toBe(2);
    await Promise.all([inbox.processPending(), inbox.processPending()]);
    expect((await memberUsers()).length).toBe(1);
    expect((await ctx.prisma.orm.public.Members.all()).length).toBe(1);
    expect((await ctx.prisma.orm.public.Credentials.all()).length).toBe(1);
    expect(
      (await storedEvents())
        .filter((event) => event.status !== "PROCESSED")
        .map((event) => ({
          type: event.eventType,
          status: event.status,
          error: event.lastError,
        })),
    ).toEqual([]);
    expect((await ctx.prisma.orm.public.WhatsAppOutbox.all()).length).toBe(1);
  });

  it("keeps history and staff echoes away from verification and ignores a different WABA", async () => {
    const pending = await signup();
    const historicalMessage = message(pending.reference, "wamid.historical");
    const payload = envelope([
      {
        field: "history",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: NUMBER },
          history: [
            {
              threads: [{ id: PHONE.slice(1), messages: [historicalMessage] }],
              metadata: { progress: 100 },
            },
          ],
        },
      },
      {
        field: "smb_message_echoes",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: NUMBER },
          message_echoes: [
            { ...historicalMessage, from: "96170000000", to: PHONE.slice(1) },
          ],
        },
      },
    ]);
    expect((await deliver(payload)).status).toBe(200);
    expect(
      (
        await deliver(
          envelope(
            [messagesChange([message(pending.reference, "wamid.other-waba")])],
            "99999999999",
          ),
        )
      ).status,
    ).toBe(200);
    await inbox.processPending();
    expect(await memberUsers()).toEqual([]);
    const events = await storedEvents();
    expect(events.filter((event) => event.status === "IGNORED").length).toBe(1);
    expect(events.filter((event) => event.status === "PROCESSED").length).toBe(
      2,
    );
  });

  it("stores every event in a mixed batch exactly once", async () => {
    const payload = envelope([
      messagesChange(
        [
          message("Hello", "wamid.multi-one"),
          message("Another message", "wamid.multi-two"),
        ],
        [
          {
            id: "wamid.multi-one",
            status: "delivered",
            recipient_id: PHONE.slice(1),
            timestamp: String(Math.floor(Date.now() / 1000)),
          },
        ],
      ),
      {
        field: "history",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: NUMBER },
          history: [
            {
              metadata: { progress: 30, phase: 0, chunk_order: 1 },
              threads: [],
            },
          ],
        },
      },
      {
        field: "smb_app_state_sync",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: NUMBER },
          state_sync: [
            {
              type: "contact",
              action: "add",
              contact: {
                phone_number: PHONE.slice(1),
                full_name: "Synthetic Contact",
              },
              metadata: { timestamp: "1700000000" },
            },
          ],
        },
      },
      {
        field: "smb_message_echoes",
        value: {
          messaging_product: "whatsapp",
          metadata: { phone_number_id: NUMBER },
          message_echoes: [
            {
              id: "wamid.echo",
              from: "96170000000",
              to: PHONE.slice(1),
              timestamp: "1700000000",
              type: "text",
              text: { body: "Synthetic staff echo" },
            },
          ],
        },
      },
      { field: "account_update", value: { event: "ACCOUNT_UPDATED" } },
    ]);
    expect((await deliver(payload)).status).toBe(200);
    expect((await deliver(payload)).status).toBe(200);
    const events = await storedEvents();
    expect(events.length).toBe(7);
    expect(new Set(events.map((event) => event.eventKey)).size).toBe(7);
    expect(events.every((event) => event.status === "PENDING")).toBe(true);
    await inbox.processPending();
    expect(
      (await storedEvents())
        .filter((event) => event.status !== "PROCESSED")
        .map((event) => ({
          type: event.eventType,
          status: event.status,
          error: event.lastError,
        })),
    ).toEqual([]);
  });

  it("rolls back an entire webhook batch if the second durable insert fails", async () => {
    const transact = ctx.prisma.runInTransaction.bind(ctx.prisma);
    const failSecond = (async (
      callback: Parameters<PrismaService["runInTransaction"]>[0],
    ) =>
      transact(async (tx) => {
        const execute = tx.execute.bind(tx);
        const insertion = jest
          .spyOn(tx, "execute")
          .mockImplementationOnce(execute)
          .mockRejectedValueOnce(new Error("test database unavailable"));
        try {
          return await callback(tx);
        } finally {
          insertion.mockRestore();
        }
      })) as PrismaService["runInTransaction"];
    const transaction = jest
      .spyOn(ctx.prisma, "runInTransaction")
      .mockImplementationOnce(failSecond);
    const response = await deliver(
      envelope([
        messagesChange([
          message("One", "wamid.rollback-one"),
          message("Two", "wamid.rollback-two"),
        ]),
      ]),
    );
    transaction.mockRestore();
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await storedEvents()).toEqual([]);
  });

  it("retries failed business processing with a redacted error and does not lose the durable event", async () => {
    const pending = await signup();
    expect(
      (await deliver(envelope([messagesChange([message(pending.reference)])])))
        .status,
    ).toBe(200);
    jest
      .spyOn(identity, "completeWhatsAppSignup")
      .mockRejectedValueOnce(new Error(`secret-${PHONE}`));
    await inbox.processPending();
    const event = (await storedEvents())[0]!;
    expect(event.status).toBe("PENDING");
    expect(event.attempts).toBe(1);
    expect(event.lastError).toBe("PROCESSING_FAILED");
    await ctx.prisma.orm.public.WhatsAppInbox.where({ id: event.id }).update({
      nextAttemptAt: asTimestamp<TimestamptzString<6>>(
        new Date(Date.now() - 1000),
      ),
    });
    await inbox.processPending();
    expect((await memberUsers()).length).toBe(1);
    expect((await storedEvents())[0]!.status).toBe("PROCESSED");
    expect((await storedEvents())[0]!.attempts).toBe(2);
  });

  it("commits verification and its durable confirmation reply together, recovering when the reply insert fails", async () => {
    const pending = await signup();
    expect(
      (await deliver(envelope([messagesChange([message(pending.reference)])])))
        .status,
    ).toBe(200);
    const messaging = ctx.app.get(WhatsAppMessagingService);
    jest
      .spyOn(messaging, "enqueueReply")
      .mockRejectedValueOnce(new Error("test reply persistence unavailable"));
    await inbox.processPending();
    expect(await memberUsers()).toEqual([]);
    expect(
      (await ctx.prisma.orm.public.PendingSignups.all())[0]!.consumedAt,
    ).toBeNull();
    expect(await ctx.prisma.orm.public.WhatsAppOutbox.all()).toEqual([]);
    const event = (await storedEvents())[0]!;
    expect(event.status).toBe("PENDING");
    await ctx.prisma.orm.public.WhatsAppInbox.where({ id: event.id }).update({
      nextAttemptAt: asTimestamp<TimestamptzString<6>>(
        new Date(Date.now() - 1000),
      ),
    });
    await inbox.processPending();
    expect((await memberUsers()).length).toBe(1);
    expect((await ctx.prisma.orm.public.WhatsAppOutbox.all()).length).toBe(1);
    expect((await storedEvents())[0]!.status).toBe("PROCESSED");
    expect((await poll(pending.pollToken)).body).toEqual({
      status: "verified",
    });
  });

  it("defaults notification consent to false and requires a fresh opt-in after a phone change", async () => {
    const cookies = await verify(await signup());
    const get = () =>
      request(ctx.app.getHttpServer())
        .get(`${API}/me/whatsapp-preferences`)
        .set("Cookie", cookies);
    const initial = await get();
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({
      birthday: false,
      membershipExpiry: false,
      updatedAt: null,
    });
    const optIn = await request(ctx.app.getHttpServer())
      .post(`${API}/me/whatsapp-preferences`)
      .set("Cookie", cookies)
      .set(CSRF_HEADERS)
      .send({ birthday: true, membershipExpiry: true });
    expect(optIn.status).toBe(200);
    expect(optIn.body.birthday).toBe(true);
    expect(optIn.body.membershipExpiry).toBe(true);
    const changed = await request(ctx.app.getHttpServer())
      .post(`${API}/me/profile`)
      .set("Cookie", cookies)
      .set(CSRF_HEADERS)
      .send({ phone: "+96172222222" });
    expect(changed.status).toBe(201);
    const after = await get();
    expect(after.body.birthday).toBe(false);
    expect(after.body.membershipExpiry).toBe(false);
    const renewed = await request(ctx.app.getHttpServer())
      .post(`${API}/me/whatsapp-preferences`)
      .set("Cookie", cookies)
      .set(CSRF_HEADERS)
      .send({ birthday: false, membershipExpiry: true });
    expect(renewed.status).toBe(200);
    expect(renewed.body.birthday).toBe(false);
    expect(renewed.body.membershipExpiry).toBe(true);
  });

  it("keeps a verified signup claim retryable if existing session persistence fails", async () => {
    const pending = await signup();
    expect(
      (await deliver(envelope([messagesChange([message(pending.reference)])])))
        .status,
    ).toBe(200);
    await inbox.processPending();
    const sessions = ctx.app.get(SessionService);
    jest
      .spyOn(sessions, "create")
      .mockRejectedValueOnce(new Error("test session persistence unavailable"));
    const interrupted = await poll(pending.pollToken);
    expect(interrupted.status).toBe(500);
    expect(interrupted.headers["set-cookie"]).toBeUndefined();
    expect(
      (await ctx.prisma.orm.public.PendingSignups.all())[0]!.claimedAt,
    ).toBeNull();
    expect(await ctx.prisma.orm.public.Sessions.all()).toEqual([]);
    const retry = await poll(pending.pollToken);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ status: "verified" });
    expect(retry.headers["set-cookie"]).toBeDefined();
    expect((await ctx.prisma.orm.public.Sessions.all()).length).toBe(1);
    expect((await poll(pending.pollToken)).body).toEqual({ status: "expired" });
    expect((await ctx.prisma.orm.public.Sessions.all()).length).toBe(1);
  });

  it("allows a signup verified before its deadline to claim its session during the short browser grace period", async () => {
    const pending = await signup();
    expect(
      await identity.completeWhatsAppSignup(PHONE, pending.reference),
    ).toBe(true);
    const stored = (await ctx.prisma.orm.public.PendingSignups.all())[0]!;
    await ctx.prisma.orm.public.PendingSignups.where({ id: stored.id }).update({
      expiresAt: asTimestamp<TimestamptzString<6>>(new Date(Date.now() - 1000)),
    });
    expect(
      await identity.completeWhatsAppSignup(PHONE, pending.reference),
    ).toBe(false);
    const response = await poll(pending.pollToken);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "verified" });
    expect(response.headers["set-cookie"]).toBeDefined();
    expect((await ctx.prisma.orm.public.Sessions.all()).length).toBe(1);
  });
});
