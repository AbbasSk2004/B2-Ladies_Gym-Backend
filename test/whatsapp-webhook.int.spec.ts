import { Logger } from "@nestjs/common";
import { jest } from "@jest/globals";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AppModule } from "../src/app.module";
import { SessionService } from "../src/core/auth/session.service";
import {
  APP_CONFIG,
  loadConfiguration,
  type AppConfig,
} from "../src/core/config/app-config";
import { PrismaService } from "../src/core/prisma/prisma.service";
import {
  WHATSAPP_EVENT_ACCEPTOR,
  type WhatsAppEventAcceptor,
  type WhatsAppWebhookEvent,
} from "../src/domain/whatsapp/whatsapp-events";
import { configureApp } from "../src/main";

const WEBHOOK = "/api/whatsapp/webhook";
const VERIFY_TOKEN = "expected-test-verify-token";
const APP_SECRET = "test-meta-app-secret";

function signed(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function messagePayload() {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "business-account-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                phone_number_id: "phone-number-1",
                display_phone_number: "96170000000",
              },
              contacts: [
                { wa_id: "96171111111", profile: { name: "Test sender" } },
              ],
              messages: [
                {
                  from: "96171111111",
                  id: "wamid.message-1",
                  timestamp: "1700000000",
                  type: "text",
                  text: { body: "Webhook test" },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function statusPayload(status = "delivered") {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "business-account-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "phone-number-1" },
              statuses: [
                {
                  id: "wamid.message-1",
                  status,
                  timestamp: "1700000001",
                  recipient_id: "96171111111",
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

interface Harness {
  app: NestExpressApplication;
  baseUrl: string;
  config: AppConfig;
  accept: ReturnType<typeof jest.fn<WhatsAppEventAcceptor["accept"]>>;
  close: () => Promise<void>;
}

/** Full application guards and HTTP pipeline; database and event storage are test doubles. */
async function harness(useAcceptor = true): Promise<Harness> {
  const loaded = loadConfiguration();
  const config: AppConfig = {
    ...loaded,
    jobs: { enabled: false },
    throttle: { enabled: false },
    whatsapp: {
      ...loaded.whatsapp,
      appId: "",
      appSecret: APP_SECRET,
      accessToken: "",
      phoneNumberId: "",
      businessAccountId: "",
      graphApiVersion: "",
      webhookVerifyToken: VERIFY_TOKEN,
    },
  };
  const accept = jest
    .fn<WhatsAppEventAcceptor["accept"]>()
    .mockResolvedValue(undefined);
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(PrismaService)
    .useValue({})
    .overrideProvider(SessionService)
    .useValue({ readToken: () => null, verify: async () => null });
  if (useAcceptor) {
    builder = builder
      .overrideProvider(WHATSAPP_EVENT_ACCEPTOR)
      .useValue({ accept });
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    rawBody: true,
    logger: false,
  });
  try {
    configureApp(app, config);
    await app.listen(0, "localhost");
  } catch (error) {
    await app.close();
    throw error;
  }
  return {
    app,
    baseUrl: `http://localhost:${(app.getHttpServer().address() as AddressInfo).port}`,
    config,
    accept,
    close: () => app.close(),
  };
}

describe("WhatsApp webhook HTTP contract", () => {
  let test: Harness;

  beforeAll(async () => {
    test = await harness();
  });

  beforeEach(() => {
    test.config.whatsapp.webhookVerifyToken = VERIFY_TOKEN;
    test.config.whatsapp.appSecret = APP_SECRET;
    test.accept.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await test?.close();
  });

  const get = (query: Record<string, string> = {}) =>
    fetch(`${test.baseUrl}${WEBHOOK}?${new URLSearchParams(query)}`, {
      redirect: "manual",
    });
  const verifyQuery = () => ({
    "hub.mode": "subscribe",
    "hub.verify_token": VERIFY_TOKEN,
    "hub.challenge": "987654321",
  });
  const post = (body: string, signature: string | null = signed(body)) =>
    fetch(`${test.baseUrl}${WEBHOOK}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(signature === null ? {} : { "X-Hub-Signature-256": signature }),
      },
      body,
      redirect: "manual",
    });

  it("returns the exact plain-text challenge at the required public route", async () => {
    const response = await get(verifyQuery());
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain(?:;|$)/);
    expect(response.headers.get("Location")).toBeNull();
    expect(await response.text()).toBe("987654321");
    expect(test.accept).not.toHaveBeenCalled();
  });

  it("returns GET verification independently of the access token and Meta app secret", async () => {
    test.config.whatsapp.appSecret = "";
    expect(test.config.whatsapp.accessToken).toBe("");
    expect(test.config.whatsapp.phoneNumberId).toBe("");
    const response = await get(verifyQuery());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("987654321");
  });

  it("preserves non-numeric challenges exactly, including leading zeros", async () => {
    const response = await get({
      ...verifyQuery(),
      "hub.challenge": "0000123-test",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("0000123-test");
  });

  it("rejects an incorrect token without returning the challenge", async () => {
    const response = await get({
      ...verifyQuery(),
      "hub.verify_token": "wrong-token",
    });
    expect(response.status).toBe(403);
    const body = await response.text();
    expect(body).not.toContain("987654321");
    expect(body).not.toContain(VERIFY_TOKEN);
  });

  it.each(["hub.mode", "hub.verify_token", "hub.challenge"])(
    "rejects a missing %s",
    async (name) => {
      const query: Record<string, string> = verifyQuery();
      delete query[name];
      const response = await get(query);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("987654321");
    },
  );

  it.each([
    ["hub.mode", ""],
    ["hub.mode", "unsubscribe"],
    ["hub.verify_token", ""],
    ["hub.challenge", ""],
  ])("rejects invalid %s parameters safely", async (name, value) => {
    const response = await get({ ...verifyQuery(), [name]: value });
    expect(response.status).toBe(403);
    await response.text();
  });

  it.each(["hub.mode", "hub.verify_token", "hub.challenge"])(
    "rejects repeated %s values",
    async (name) => {
      const query = new URLSearchParams(verifyQuery());
      query.append(
        name,
        verifyQuery()[name as keyof ReturnType<typeof verifyQuery>],
      );
      const response = await fetch(`${test.baseUrl}${WEBHOOK}?${query}`, {
        redirect: "manual",
      });
      expect(response.status).toBe(403);
      await response.text();
    },
  );

  it("fails closed when the configured verification token is missing", async () => {
    test.config.whatsapp.webhookVerifyToken = "";
    const response = await get(verifyQuery());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("987654321");
  });

  it("does not log verification query credentials when rejecting the request", async () => {
    const warning = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
    try {
      const response = await get({
        ...verifyQuery(),
        "hub.verify_token": "probe-secret-must-not-be-logged",
      });
      expect(response.status).toBe(403);
      await response.text();
      expect(warning).toHaveBeenCalled();
      const logs = warning.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logs).not.toContain("probe-secret-must-not-be-logged");
      expect(logs).not.toContain(VERIFY_TOKEN);
      expect(logs).not.toContain("hub.verify_token");
    } finally {
      warning.mockRestore();
    }
  });

  it.each([
    "/api/v1/api/whatsapp/webhook",
    "/api/v1/whatsapp/webhook",
    "/api/api/whatsapp/webhook",
  ])("does not register a duplicate route at %s", async (path) => {
    const response = await fetch(
      `${test.baseUrl}${path}?${new URLSearchParams(verifyQuery())}`,
      {
        redirect: "manual",
      },
    );
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).not.toContain(VERIFY_TOKEN);
    expect(body).not.toContain("hub.verify_token");
  });

  it("preserves authentication on existing protected API routes", async () => {
    const response = await fetch(`${test.baseUrl}/api/v1/admin/members`, {
      redirect: "manual",
    });
    expect(response.status).toBe(401);
    await response.text();
  });

  it("accepts a raw-byte signed incoming message without cookies or a CSRF token", async () => {
    // Whitespace and Unicode ensure signature verification cannot reserialize the JSON body.
    const payload = messagePayload();
    payload.entry[0]!.changes[0]!.value.messages[0]!.text.body = "مرحبا";
    const body = `\n  ${JSON.stringify(payload, null, 2)}\n`;
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
    expect(test.accept).toHaveBeenCalledTimes(1);
    const events = test.accept.mock.calls[0]![0];
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        kind: "message",
        businessAccountId: "business-account-1",
        phoneNumberId: "phone-number-1",
        eventKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
  });

  it.each(["delivered", "read"])(
    "classifies %s status events separately",
    async (status) => {
      const response = await post(JSON.stringify(statusPayload(status)));
      expect(response.status).toBe(200);
      await response.text();
      expect(test.accept.mock.calls[0]![0][0]).toEqual(
        expect.objectContaining({
          kind: "status",
          businessAccountId: "business-account-1",
          phoneNumberId: "phone-number-1",
          eventKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      );
    },
  );

  it("uses stable keys on retries while separating messages and status transitions", async () => {
    const bodies = [
      JSON.stringify(messagePayload()),
      JSON.stringify(messagePayload(), null, 2),
      JSON.stringify(statusPayload("delivered")),
      JSON.stringify(statusPayload("read")),
    ];
    for (const body of bodies) {
      const response = await post(body);
      expect(response.status).toBe(200);
      await response.text();
    }
    const keys = test.accept.mock.calls.map((call) => call[0][0]!.eventKey);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set([keys[0], keys[2], keys[3]]).size).toBe(3);
  });

  it("collapses duplicate messages within one batch before acceptance", async () => {
    const payload = messagePayload();
    const messages = payload.entry[0]!.changes[0]!.value.messages;
    messages.push({ ...messages[0]!, text: { ...messages[0]!.text } });
    const response = await post(JSON.stringify(payload));
    expect(response.status).toBe(200);
    await response.text();
    expect(test.accept.mock.calls[0]![0]).toHaveLength(1);
  });

  it("rejects the whole malformed batch before accepting its valid message", async () => {
    const payload = messagePayload();
    payload.entry[0]!.changes[0]!.value.messages.push({
      from: "96171111111",
      id: "",
      timestamp: "1700000000",
      type: "text",
      text: { body: "Invalid" },
    });
    const response = await post(JSON.stringify(payload));
    expect(response.status).toBe(400);
    await response.text();
    expect(test.accept).not.toHaveBeenCalled();
  });

  it("retains valid unfamiliar changes for durable acceptance", async () => {
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "business-account-1",
          changes: [
            {
              field: "message_template_status_update",
              value: {
                message_template_id: "template-1",
                event: "APPROVED",
              },
            },
          ],
        },
      ],
    });
    const response = await post(body);
    expect(response.status).toBe(200);
    await response.text();
    expect(test.accept.mock.calls[0]![0][0]).toEqual(
      expect.objectContaining({ kind: "change" }),
    );
  });

  it.each([
    ["missing", null],
    ["invalid", `sha256=${"0".repeat(64)}`],
    ["unprefixed", "0".repeat(64)],
    ["malformed", "sha256=not-hex"],
  ])(
    "rejects a %s POST signature without accepting events",
    async (_name, signature) => {
      const response = await post(JSON.stringify(messagePayload()), signature);
      expect(response.status).toBe(403);
      await response.text();
      expect(test.accept).not.toHaveBeenCalled();
    },
  );

  it("rejects a body modified after its signature was calculated", async () => {
    const body = JSON.stringify(messagePayload());
    const response = await post(`${body} `, signed(body));
    expect(response.status).toBe(403);
    await response.text();
    expect(test.accept).not.toHaveBeenCalled();
  });

  it("fails closed when META_APP_SECRET is missing", async () => {
    test.config.whatsapp.appSecret = "";
    const response = await post(JSON.stringify(messagePayload()));
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).not.toContain(APP_SECRET);
    expect(test.accept).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON safely", async () => {
    const response = await post(
      '{"access_token":"payload-secret-must-not-be-reflected", invalid',
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(
      "payload-secret-must-not-be-reflected",
    );
    expect(test.accept).not.toHaveBeenCalled();
  });

  it.each([
    { object: "page", entry: [] },
    { object: "whatsapp_business_account", entry: [] },
    {
      object: "whatsapp_business_account",
      entry: [{ id: "business-account-1", changes: [] }],
    },
    {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "business-account-1",
          changes: [
            {
              field: "messages",
              value: { messages: [{ id: "wamid.incomplete" }] },
            },
          ],
        },
      ],
    },
  ])(
    "rejects malformed signed event payload %# without accepting it",
    async (payload) => {
      const response = await post(JSON.stringify(payload));
      expect([400, 422]).toContain(response.status);
      await response.text();
      expect(test.accept).not.toHaveBeenCalled();
    },
  );

  it("accepts a signed history batch larger than the browser API's 512kb limit", async () => {
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "business-account-1",
          changes: [
            {
              field: "history",
              value: {
                history: [
                  {
                    messages: [
                      {
                        id: "wamid.large-history",
                        text: { body: "x".repeat(513 * 1024) },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const response = await post(body);
    expect(response.status).toBe(200);
    await response.text();
    expect(test.accept).toHaveBeenCalledTimes(1);
  });

  it("preserves a bounded 16mb limit for WhatsApp synchronization payloads", async () => {
    const payload = messagePayload();
    payload.entry[0]!.changes[0]!.value.messages[0]!.text.body = "x".repeat(
      16 * 1024 * 1024 + 1,
    );
    const response = await post(JSON.stringify(payload));
    expect(response.status).toBe(413);
    await response.text();
    expect(test.accept).not.toHaveBeenCalled();
  });

  it("waits for event acceptance before returning success", async () => {
    let release!: () => void;
    let called!: () => void;
    const invoked = new Promise<void>((resolve) => {
      called = resolve;
    });
    const accepted = new Promise<void>((resolve) => {
      release = resolve;
    });
    test.accept.mockImplementation(
      async (_events: readonly WhatsAppWebhookEvent[]) => {
        called();
        await accepted;
      },
    );
    let completed = false;
    const pending = post(JSON.stringify(messagePayload())).then((response) => {
      completed = true;
      return response;
    });
    await invoked;
    expect(completed).toBe(false);
    release();
    const response = await pending;
    expect(response.status).toBe(200);
    await response.text();
  });

  it("does not acknowledge a failed acceptance attempt", async () => {
    test.accept.mockRejectedValue(new Error("test storage failure"));
    const response = await post(JSON.stringify(messagePayload()));
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.status).toBeLessThan(600);
    expect(await response.text()).not.toContain("test storage failure");
  });

  it("returns 503 when the durable database acceptor cannot persist signed events", async () => {
    const unavailable = await harness(false);
    try {
      const body = JSON.stringify(messagePayload());
      const response = await fetch(`${unavailable.baseUrl}${WEBHOOK}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": signed(body),
        },
        body,
      });
      expect(response.status).toBe(503);
      await response.text();
    } finally {
      await unavailable.close();
    }
  });
});
