import { jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import {
  loadConfiguration,
  type AppConfig,
} from "../src/core/config/app-config";
import { PrismaService } from "../src/core/prisma/prisma.service";
import { asTimestamp, asVarchar, type User } from "../src/core/prisma/types";
import {
  WhatsAppConnectionService,
  encryptWhatsAppToken,
} from "../src/domain/whatsapp/whatsapp-connection.service";
import {
  WhatsAppGraphClient,
  WhatsAppGraphError,
} from "../src/domain/whatsapp/whatsapp-graph";
import { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import { AutomationService } from "../src/domain/automation/automation.service";
import { resetDatabase } from "./helpers/test-app";

describe("Durable WhatsApp outbound delivery with mocked Meta", () => {
  let prisma: PrismaService;
  let config: AppConfig;
  let connection: WhatsAppConnectionService;
  let messaging: WhatsAppMessagingService;
  let memberId: string;
  let userId: string;
  const now = new Date("2026-11-17T07:00:00Z");
  const key = Buffer.alloc(32, 9).toString("base64");
  const request = jest.fn<WhatsAppGraphClient["request"]>();
  const list = jest.fn<WhatsAppGraphClient["list"]>();
  const templates = [
    {
      name: "birthday_example",
      language: "en_US",
      status: "APPROVED",
      components: [{ type: "BODY", text: "Happy birthday {{1}}" }],
    },
    {
      name: "expiry_example",
      language: "en_US",
      status: "APPROVED",
      components: [
        { type: "BODY", text: "Hello {{1}}, membership ends {{2}}" },
      ],
    },
  ];
  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.ping();
  });
  afterAll(async () => {
    await prisma.onModuleDestroy();
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    request
      .mockReset()
      .mockResolvedValue({ messages: [{ id: "wamid.mock-sent" }] });
    list.mockReset().mockResolvedValue(templates);
    const loaded = loadConfiguration();
    config = {
      ...loaded,
      env: "production",
      whatsapp: {
        ...loaded.whatsapp,
        appId: "1692665032870060",
        appSecret: "test-secret",
        webhookVerifyToken: "test-verify",
        tokenEncryptionKey: key,
        automationsEnabled: true,
        birthdayTemplateName: "birthday_example",
        membershipExpiryTemplateName: "expiry_example",
        templateLanguage: "en_US",
        graphApiVersion: "v26.0",
        embeddedSignupConfigId: "1413417447199931",
      },
    };
    const graph = { request, list } as unknown as WhatsAppGraphClient;
    connection = new WhatsAppConnectionService(prisma, graph, config);
    messaging = new WhatsAppMessagingService(
      prisma,
      connection,
      graph,
      config,
      new AutomationService(prisma, config),
    );
    const timestamp = asTimestamp<User["updatedAt"]>(new Date());
    const user = await prisma.orm.public.Users.create({
      role: "MEMBER",
      firstName: asVarchar<80>("Sarah"),
      fatherName: asVarchar<80>("Elias"),
      familyName: asVarchar<80>("Khoury"),
      phone: asVarchar<32>("+96171111111"),
      phoneNormalized: asVarchar<20>("+96171111111"),
      updatedAt: timestamp,
    });
    userId = user.id;
    const member = await prisma.orm.public.Members.create({
      userId: user.id,
      birthDate: "1990-11-17",
      updatedAt: timestamp,
    });
    memberId = member.id;
    await prisma.runtime().execute(
      prisma.raw.sql`
      UPDATE members SET whatsapp_consent = ${JSON.stringify({ phone: "+96171111111", birthday: true, membershipExpiry: true })}::jsonb
      WHERE id = ${memberId}::uuid
    `
        .affectedCount()
        .build(),
    );
    const encrypted = encryptWhatsAppToken(
      "test-token",
      key,
      "974549005720397:1374877482380790",
    );
    await prisma.runtime().execute(
      prisma.raw.sql`
      INSERT INTO whatsapp_connections(id,business_account_id,phone_number_id,display_phone,token_encrypted,
        expires_at,connected_at,coexistence,automations_enabled,sync)
      VALUES ('primary','974549005720397','1374877482380790','+96170000000',${encrypted},
        ${new Date(Date.now() + 60 * 86400000).toISOString()}::timestamptz,now(),true,true,'{"historySharing":true}'::jsonb)
    `
        .affectedCount()
        .build(),
    );
  });
  // Delivery tests start from committed outbox records. Automation tests cover
  // task materialization and deduplication before this sender takes over.
  async function persistOutbox(input: {
    dedupeKey?: string;
    kind?: "birthday" | "membership-expiry";
    subscriptionId?: string;
    expectedExpiry?: string;
    templateName?: string;
    parameters?: string[];
  } = {}) {
    await prisma.runtime().execute(prisma.raw.sql`
      INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,subscription_id,kind,recipient,template_name,parameters,expected_expiry)
      VALUES(${randomUUID()}::uuid,${input.dedupeKey ?? `birthday:${memberId}:2026`},${memberId}::uuid,
        NULLIF(${input.subscriptionId ?? ""},'')::uuid,${input.kind ?? "birthday"},'+96171111111',
        ${input.templateName ?? "birthday_example"},${JSON.stringify(input.parameters ?? ["Sarah"])}::jsonb,
        NULLIF(${input.expectedExpiry ?? ""},'')::timestamptz)
    `.affectedCount().build());
  }
  async function status() {
    const [row] = await prisma.runtime().query(
      prisma.raw.sql`
      SELECT status,COALESCE(delivery_status,'') AS "deliveryStatus",COALESCE(last_error,'') AS error,
        COALESCE(message_id,'') AS "messageId",id FROM whatsapp_outbox ORDER BY created_at LIMIT 1
    `
        .returnsRow({
          status: "pg/text@1",
          deliveryStatus: "pg/text@1",
          error: "pg/text@1",
          messageId: "pg/text@1",
          id: "pg/uuid@1",
        })
        .build(),
    );
    return row;
  }
  async function paidSubscription(starts: string, ends: string, name: string) {
    const updatedAt = asTimestamp<User["updatedAt"]>(now);
    const plan = await prisma.orm.public.MembershipPlans.create({
      name: { en: name, ar: name },
      description: { en: "", ar: "" },
      period: "MONTHLY",
      durationDays: 30,
      priceMinor: 5500n,
      currencyCode: asVarchar<3>("USD"),
      entitlementMode: "NONE",
      benefits: [],
      limitations: [],
      status: "PUBLISHED",
      updatedAt,
    });
    const subscription = await prisma.orm.public.Subscriptions.create({
      memberId,
      planId: plan.id,
      status: "ACTIVE",
      startsAt: asTimestamp<User["updatedAt"]>(starts),
      endsAt: asTimestamp<User["updatedAt"]>(ends),
      approvedAt: updatedAt,
      durationDaysAtPurchase: 30,
      planNameSnapshot: { en: name, ar: name },
      priceAtPurchaseMinor: 5500n,
      currencyAtPurchaseCode: asVarchar<3>("USD"),
      entitlementSnapshot: { mode: "NONE" },
      updatedAt,
    });
    await prisma.orm.public.Payments.create({
      memberId,
      purpose: "MEMBERSHIP",
      method: "CASH",
      status: "PAID",
      subscriptionId: subscription.id,
      amountMinor: 5500n,
      currencyCode: asVarchar<3>("USD"),
      paidAt: updatedAt,
      updatedAt,
    });
    return subscription.id;
  }
  it("sends a persisted birthday once despite concurrent workers", async () => {
    await persistOutbox();
    let releaseSend!: () => void;
    let observeSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => { observeSend = resolve; });
    const heldSend = new Promise<void>((resolve) => { releaseSend = resolve; });
    request.mockImplementationOnce(async () => {
      observeSend();
      await heldSend;
      return { messages: [{ id: "wamid.mock-sent" }] };
    });
    const firstWorker = messaging.processPending(now);
    try {
      await sendStarted;
      expect(await messaging.processPending(now)).toBe(0);
      expect(request).toHaveBeenCalledTimes(1);
      expect(await status()).toMatchObject({ status: "SENDING" });
    } finally {
      releaseSend();
      await firstWorker;
    }
    expect(request).toHaveBeenCalledTimes(1);
    expect(await status()).toMatchObject({
      status: "SENT",
      messageId: "wamid.mock-sent",
    });
    await messaging.processPending(now);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[2]?.body).toMatchObject({
      type: "template",
      to: "96171111111",
      template: {
        name: "birthday_example",
        language: { code: "en_US" },
        components: [
          { type: "body", parameters: [{ type: "text", text: "Sarah" }] },
        ],
      },
    });
  });
  it("suppresses a queued birthday if consent is withdrawn before sending", async () => {
    await persistOutbox();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE members SET whatsapp_consent='{}'::jsonb WHERE id=${memberId}::uuid`
          .affectedCount()
          .build(),
      );
    await messaging.processPending(now);
    expect(request).not.toHaveBeenCalled();
    expect(await status()).toMatchObject({ status: "SUPPRESSED" });
  });
  it("sends the approved expiry reminder exactly three calendar days before expiry without a qualifying renewal", async () => {
    const subscriptionId = await paidSubscription(
      "2026-10-21T10:00:00Z",
      "2026-11-20T10:00:00Z",
      "Current",
    );
    const input = {
      dedupeKey: `membership-expiry:${subscriptionId}:3-days`,
      kind: "membership-expiry" as const,
      subscriptionId,
      expectedExpiry: "2026-11-20T10:00:00Z",
      templateName: "expiry_example",
      parameters: ["Sarah", "2026-11-20"],
    };
    await persistOutbox(input);
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "SENT" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[2]?.body).toMatchObject({
      template: {
        name: "expiry_example",
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Sarah" },
              { type: "text", text: "2026-11-20" },
            ],
          },
        ],
      },
    });
  });
  it("suppresses the queued expiry reminder when a confirmed consecutive paid renewal arrives before delivery", async () => {
    const subscriptionId = await paidSubscription(
      "2026-10-21T10:00:00Z",
      "2026-11-20T10:00:00Z",
      "Current",
    );
    await persistOutbox({
      dedupeKey: `membership-expiry:${subscriptionId}:3-days`,
      kind: "membership-expiry",
      subscriptionId,
      expectedExpiry: "2026-11-20T10:00:00Z",
      templateName: "expiry_example",
      parameters: ["Sarah", "2026-11-20"],
    });
    await paidSubscription(
      "2026-11-20T10:00:00Z",
      "2026-12-20T10:00:00Z",
      "Approved next period",
    );
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "SUPPRESSED" });
    expect(request).not.toHaveBeenCalled();
  });
  it("suppresses changed recipient even if fresh consent belongs to the new number", async () => {
    await persistOutbox();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE users SET phone_normalized='+96172222222' WHERE id=${userId}::uuid`
          .affectedCount()
          .build(),
      );
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE members SET whatsapp_consent='{"phone":"+96172222222","birthday":true}'::jsonb WHERE id=${memberId}::uuid`
          .affectedCount()
          .build(),
      );
    await messaging.processPending(now);
    expect(request).not.toHaveBeenCalled();
    expect(await status()).toMatchObject({ status: "SUPPRESSED" });
  });
  it("blocks missing approved templates and expired tokens before submission", async () => {
    await persistOutbox();
    list.mockResolvedValue([{ ...templates[0], status: "PENDING" }]);
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "BLOCKED" });
    expect(request).not.toHaveBeenCalled();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_connections SET expires_at=now()-interval '1 day'`
          .affectedCount()
          .build(),
      );
    expect(await connection.credentials()).toBeNull();
  });
  it("records ambiguous timeouts without automatic retries", async () => {
    await persistOutbox();
    request.mockRejectedValue(new WhatsAppGraphError("TRANSPORT", false, true));
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "UNKNOWN" });
    await messaging.processPending(now);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("safely retries a definite rate limit and sends on the later attempt", async () => {
    await persistOutbox();
    request.mockRejectedValueOnce(
      new WhatsAppGraphError("130429", true, false, 60),
    );
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "RETRY" });
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_outbox SET next_attempt_at=now()+interval '30 days'`
          .affectedCount()
          .build(),
      );
    await messaging.processPending(now);
    expect(request).toHaveBeenCalledTimes(1);
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_outbox SET next_attempt_at=now()-interval '1 minute'`
          .affectedCount()
          .build(),
      );
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "SENT" });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("marks an expired in-flight claim unknown instead of sending again", async () => {
    await persistOutbox();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_outbox SET status='SENDING',locked_until=now()-interval '1 day'`
          .affectedCount()
          .build(),
      );
    await messaging.processPending(now);
    expect(await status()).toMatchObject({ status: "UNKNOWN" });
    expect(request).not.toHaveBeenCalled();
  });
  it("reconciles signed delivery/read callbacks for an unknown send without regressing later states", async () => {
    await persistOutbox();
    const queued = await status();
    await prisma
      .runtime()
      .execute(
        prisma.raw.sql`UPDATE whatsapp_outbox SET status='UNKNOWN'`
          .affectedCount()
          .build(),
      );
    await messaging.applyStatus({
      id: "wamid.recovered",
      status: "read",
      timestamp: "1794898900",
      biz_opaque_callback_data: queued!.id,
    });
    await messaging.applyStatus({
      id: "wamid.recovered",
      status: "delivered",
      timestamp: "1794898890",
    });
    await messaging.applyStatus({
      id: "wamid.recovered",
      status: "failed",
      timestamp: "1794898880",
    });
    expect(await status()).toMatchObject({
      status: "SENT",
      deliveryStatus: "read",
      messageId: "wamid.recovered",
    });
    expect(request).not.toHaveBeenCalled();
  });
  it("records delivery failure correctly even before any sent status", async () => {
    await persistOutbox();
    const queued = await status();
    await messaging.applyStatus({
      id: "wamid.failed",
      status: "failed",
      timestamp: "1794898900",
      biz_opaque_callback_data: queued!.id,
    });
    expect(await status()).toMatchObject({
      status: "FAILED",
      deliveryStatus: "failed",
    });
  });
  it("keeps local development from sending even if automation flags were supplied", async () => {
    await persistOutbox();
    config.env = "development";
    expect(await messaging.processPending(now)).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });
  it("deduplicates verification replies and suppresses them when their service window closes", async () => {
    const stamp = String(Math.floor(Date.now() / 1000));
    expect(
      await messaging.enqueueReply(
        "+96171111111",
        "verification-event",
        "Signup verified",
        stamp,
      ),
    ).toBe(true);
    expect(
      await messaging.enqueueReply(
        "+96171111111",
        "verification-event",
        "Signup verified",
        stamp,
      ),
    ).toBe(false);
    await messaging.processPending(new Date(Date.now() + 25 * 60 * 60_000));
    expect(await status()).toMatchObject({ status: "SUPPRESSED" });
    expect(request).not.toHaveBeenCalled();
  });
  it("keeps sync progress and batch counts unchanged when a durable change is replayed", async () => {
    const value = {
      history: [
        { metadata: { phase: 1, chunk_order: 3, progress: 55 }, threads: [] },
      ],
    };
    await prisma.runtime().execute(
      prisma.raw.sql`
      INSERT INTO whatsapp_inbox(id,event_key,kind,event_type,business_account_id,payload)
      VALUES (${randomUUID()}::uuid,'history-stable','change','history','974549005720397',${JSON.stringify({ field: "history", value })}::jsonb)
    `
        .affectedCount()
        .build(),
    );
    await connection.processChange("history", value);
    await connection.processChange("history", value);
    await connection.processChange("history", {
      history: [
        { metadata: { phase: 1, chunk_order: 1, progress: 20 }, threads: [] },
      ],
    });
    const state = await connection.getStatus();
    expect(state.connection?.sync).toMatchObject({
      history: { progress: 55, batches: 1, phases: { "1": 3 } },
    });
  });

  function onboardingMocks(coexistence = true) {
    request.mockImplementation(async (path) => {
      if (path === "oauth/access_token")
        return { access_token: "new-encrypted-token", expires_in: 60 * 86400 };
      if (path === "debug_token")
        return {
          data: {
            is_valid: true,
            app_id: config.whatsapp.appId,
            type: "SYSTEM_USER",
            expires_at: Math.floor(Date.now() / 1000) + 60 * 86400,
            scopes: [
              "whatsapp_business_management",
              "whatsapp_business_messaging",
            ],
          },
        };
      if (path.endsWith("/smb_app_data"))
        return {
          messaging_product: "whatsapp",
          request_id: `request-${request.mock.calls.length}`,
        };
      return { success: true };
    });
    list.mockImplementation(async (path) => {
      if (path.endsWith("/phone_numbers"))
        return [
          {
            id: "1374877482380790",
            display_phone_number: "+96170000000",
            is_on_biz_app: coexistence,
            platform_type: "CLOUD_API",
          },
        ];
      if (path.endsWith("/subscribed_apps"))
        return [{ whatsapp_business_api_data: { id: config.whatsapp.appId } }];
      return templates;
    });
  }
  it("completes admin-bound signup once, verifies authoritative Coexistence assets, encrypts token, and never registers the number", async () => {
    onboardingMocks();
    const attempt = await connection.startSignup(userId);
    const input = {
      attemptId: attempt.attemptId,
      code: "mock-oauth-code",
      wabaId: "974549005720397",
      historySharing: true,
    };
    const state = await connection.completeSignup(userId, input);
    expect(state.connection).toMatchObject({
      businessAccountId: "974549005720397",
      phoneNumberId: "1374877482380790",
      coexistence: true,
      automationsEnabled: false,
      sync: {
        contacts: { status: "REQUESTED" },
        history: { status: "REQUESTED" },
      },
    });
    expect((await connection.credentials())?.accessToken).toBe(
      "new-encrypted-token",
    );
    expect(
      request.mock.calls.some(([path]) => /register|deregister/.test(path)),
    ).toBe(false);
    const count = request.mock.calls.length;
    await connection.completeSignup(userId, input);
    expect(request).toHaveBeenCalledTimes(count);
    const [row] = await prisma
      .runtime()
      .query(
        prisma.raw.sql`SELECT token_encrypted FROM whatsapp_connections`
          .returnsRow({ token_encrypted: "pg/text@1" })
          .build(),
      );
    expect(row?.token_encrypted).not.toContain("new-encrypted-token");
  });
  it("preserves valid existing credentials when a Meta phone is API-only or unauthorized", async () => {
    onboardingMocks(false);
    const attempt = await connection.startSignup(userId);
    await expect(
      connection.completeSignup(userId, {
        attemptId: attempt.attemptId,
        code: "mock-code",
        wabaId: "974549005720397",
        historySharing: true,
      }),
    ).rejects.toThrow();
    expect((await connection.credentials())?.accessToken).toBe("test-token");
    expect(
      request.mock.calls.some(([path]) => path.endsWith("/subscribed_apps")),
    ).toBe(false);
  });
  it("rejects an expired, different-admin, or account-changing attempt before exchanging its code", async () => {
    onboardingMocks();
    const attempt = await connection.startSignup(userId);
    await expect(
      connection.completeSignup(randomUUID(), {
        attemptId: attempt.attemptId,
        code: "code",
        wabaId: "974549005720397",
        historySharing: true,
      }),
    ).rejects.toThrow();
    await expect(
      connection.completeSignup(userId, {
        attemptId: attempt.attemptId,
        code: "code",
        wabaId: "other-account",
        historySharing: true,
      }),
    ).rejects.toThrow();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_signup_attempts SET expires_at=now()-interval '1 minute' WHERE id=${attempt.attemptId}::uuid`
          .affectedCount()
          .build(),
      );
    await expect(
      connection.completeSignup(userId, {
        attemptId: attempt.attemptId,
        code: "code",
        wabaId: "974549005720397",
        historySharing: true,
      }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect((await connection.credentials())?.accessToken).toBe("test-token");
  });
  it("honors history sharing choice and guards one-time synchronization within its deadline", async () => {
    onboardingMocks();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_connections SET sync='{"historySharing":false}'::jsonb`
          .affectedCount()
          .build(),
      );
    await connection.requestSync({ historySharing: false });
    await connection.requestSync({ historySharing: false });
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      connection.requestSync({ historySharing: true }),
    ).rejects.toThrow();
    await prisma
      .runtime()
      .execute(
        prisma.raw
          .sql`UPDATE whatsapp_connections SET connected_at=now()-interval '25 hours',sync='{"historySharing":true}'::jsonb`
          .affectedCount()
          .build(),
      );
    await expect(
      connection.requestSync({ historySharing: true }),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("keeps automation activation off unless the admin enables it with a valid connection and approved templates", async () => {
    await connection.setAutomations(false);
    list.mockResolvedValue([
      { ...templates[0], status: "PENDING" },
      templates[1]!,
    ]);
    await expect(connection.setAutomations(true)).rejects.toThrow();
    expect((await connection.getStatus()).connection?.automationsEnabled).toBe(
      false,
    );
    list.mockResolvedValue(templates);
    await connection.setAutomations(true);
    expect((await connection.getStatus()).connection?.automationsEnabled).toBe(
      true,
    );
    config.whatsapp.automationsEnabled = false;
    await expect(connection.setAutomations(true)).rejects.toThrow();
  });
});
