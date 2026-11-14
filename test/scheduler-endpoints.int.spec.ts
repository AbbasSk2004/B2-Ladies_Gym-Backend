import { jest } from "@jest/globals";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { configureApp } from "../src/main";
import {
  APP_CONFIG,
  loadConfiguration,
  type AppConfig,
} from "../src/core/config/app-config";
import {
  AuthenticationGuard,
  CsrfGuard,
  RolesGuard,
} from "../src/core/auth/auth.guards";
import { SessionService } from "../src/core/auth/session.service";
import { PrismaService } from "../src/core/prisma/prisma.service";
import {
  AutomationSchedulerController,
  SchedulerAuthGuard,
} from "../src/domain/automation/automation-scheduler.controller";
import { AutomationSchedulerService } from "../src/domain/automation/automation-scheduler.service";
import { SchedulerSyncService } from "../src/domain/automation/scheduler-sync.service";
import type { AutomationService } from "../src/domain/automation/automation.service";
import type { WhatsAppInboxService } from "../src/domain/whatsapp/whatsapp-inbox.service";
import type { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import {
  DISPATCH_PATH,
  SCHEDULE_PATH,
  STATUS_PATH,
  schedulerSignature,
} from "../src/domain/automation/scheduler-auth";

/** Production HTTP parsing/guards, with no customer database or external network. */
describe("signed scheduler HTTP endpoints", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let config: AppConfig;
  let scheduler: AutomationSchedulerService;
  const query = jest.fn<() => Promise<unknown[]>>();
  const readToken = jest.fn();
  const verifySession = jest.fn();
  const dispatchDue = jest.fn();
  const processInbox = jest.fn();
  const processOutbox = jest.fn();

  beforeAll(async () => {
    config = { ...loadConfiguration(), env: "test" };
    config.scheduler = {
      enabled: false,
      workerUrl: "https://scheduler.example.test",
      syncSecret: "s".repeat(32),
      callbackSecret: "c".repeat(32),
    };
    const prisma = {
      raw: new PrismaService().raw,
      runtime: () => ({ query }),
    } as unknown as PrismaService;
    const sync = new SchedulerSyncService(prisma, config);
    scheduler = new AutomationSchedulerService(
      prisma,
      config,
      { dispatchDue } as unknown as AutomationService,
      { processPending: processInbox } as unknown as WhatsAppInboxService,
      { processPending: processOutbox } as unknown as WhatsAppMessagingService,
      sync,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [AutomationSchedulerController],
      providers: [
        SchedulerAuthGuard,
        { provide: APP_CONFIG, useValue: config },
        { provide: AutomationSchedulerService, useValue: scheduler },
        {
          provide: SessionService,
          useValue: { readToken, verify: verifySession },
        },
        { provide: APP_GUARD, useClass: AuthenticationGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: CsrfGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
      logger: false,
    });
    configureApp(app, config);
    await app.listen(0, "localhost");
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://localhost:${address.port}`;
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    config.scheduler.enabled = false;
    config.automation.enabled = false;
    query.mockResolvedValue([]);
  });

  function signed(
    method: string,
    path: string,
    body = "",
    timestamp = String(Math.floor(Date.now() / 1000)),
    secret = config.scheduler.callbackSecret,
  ) {
    return {
      "x-scheduler-timestamp": timestamp,
      "x-scheduler-signature": schedulerSignature(
        secret,
        timestamp,
        method,
        path,
        body,
      ),
    };
  }
  function noBusinessWork() {
    expect(query).not.toHaveBeenCalled();
    expect(dispatchDue).not.toHaveBeenCalled();
    expect(processInbox).not.toHaveBeenCalled();
    expect(processOutbox).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
    expect(verifySession).not.toHaveBeenCalled();
  }

  it("authenticates each machine operation while disabled without querying the database or cookie sessions", async () => {
    for (const path of [SCHEDULE_PATH, STATUS_PATH]) {
      const response = await request(baseUrl)
        .get(path)
        .set(signed("GET", path))
        .set("Cookie", "admin_session=forged; member_session=forged");
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toMatchObject({ enabled: false, nextWakeAt: null });
    }
    const response = await request(baseUrl)
      .post(DISPATCH_PATH)
      .set(signed("POST", DISPATCH_PATH, "{}"))
      .set("Content-Type", "application/json")
      .send("{}");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      enabled: false,
      tasks: { claimed: 0, queued: 0, completed: 0 },
      outboxProcessed: 0,
    });
    noBusinessWork();
  });

  it("rejects unsigned requests even with forged administrator cookies before querying anything", async () => {
    config.scheduler.enabled = true;
    config.automation.enabled = true;
    for (const path of [SCHEDULE_PATH, STATUS_PATH]) {
      expect(
        (await request(baseUrl).get(path).set("Cookie", "admin_session=forged"))
          .status,
      ).toBe(401);
    }
    expect(
      (
        await request(baseUrl)
          .post(DISPATCH_PATH)
          .set("Cookie", "admin_session=forged")
          .set("Content-Type", "application/json")
          .send("{}")
      ).status,
    ).toBe(401);
    noBusinessWork();
  });

  it.each([
    "query",
    "wrong-method",
    "changed-bytes",
    "nonempty-body",
    "expired",
    "wrong-secret",
    "duplicate-signature",
    "duplicate-timestamp",
  ])(
    "rejects %s requests at the real raw-body/guard boundary",
    async (kind) => {
      config.scheduler.enabled = true;
      config.automation.enabled = true;
      let path = DISPATCH_PATH;
      let body = "{}";
      let headers: Record<string, string | string[]> = signed(
        "POST",
        path,
        body,
      );
      if (kind === "query") {
        path += "?force=1";
        headers = signed("POST", path, body);
      }
      if (kind === "wrong-method") headers = signed("GET", path, body);
      if (kind === "changed-bytes") body = "{ }";
      if (kind === "nonempty-body") {
        body = '{"limit":50}';
        headers = signed("POST", path, body);
      }
      if (kind === "expired")
        headers = signed(
          "POST",
          path,
          body,
          String(Math.floor(Date.now() / 1000) - 301),
        );
      if (kind === "wrong-secret")
        headers = signed("POST", path, body, undefined, "x".repeat(32));
      if (kind === "duplicate-signature")
        headers["x-scheduler-signature"] = [
          String(headers["x-scheduler-signature"]),
          String(headers["x-scheduler-signature"]),
        ];
      if (kind === "duplicate-timestamp")
        headers["x-scheduler-timestamp"] = [
          String(headers["x-scheduler-timestamp"]),
          String(headers["x-scheduler-timestamp"]),
        ];
      const response = await request(baseUrl)
        .post(path)
        .set(headers)
        .set("Content-Type", "application/json")
        .send(body);
      expect(response.status).toBe(401);
      noBusinessWork();
    },
  );

  it("rejects signed GET bodies and invalid JSON without database activity", async () => {
    expect(
      (
        await request(baseUrl)
          .get(SCHEDULE_PATH)
          .set(signed("GET", SCHEDULE_PATH, "{}"))
          .set("Content-Type", "application/json")
          .send("{}")
      ).status,
    ).toBe(401);
    expect(
      (
        await request(baseUrl)
          .post(DISPATCH_PATH)
          .set(signed("POST", DISPATCH_PATH, "{invalid"))
          .set("Content-Type", "application/json")
          .send("{invalid")
      ).status,
    ).toBe(400);
    noBusinessWork();
  });

  it("requires both feature flags before a signed request can query scheduling state", async () => {
    config.scheduler.enabled = true;
    const disabled = await request(baseUrl)
      .get(SCHEDULE_PATH)
      .set(signed("GET", SCHEDULE_PATH));
    expect(disabled.status).toBe(200);
    expect(disabled.body.enabled).toBe(false);
    noBusinessWork();
    config.automation.enabled = true;
    const enabled = await request(baseUrl)
      .get(SCHEDULE_PATH)
      .set(signed("GET", SCHEDULE_PATH));
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({
      enabled: true,
      nextWakeAt: null,
      work: { tasks: false, inbox: false, outbox: false },
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(readToken).not.toHaveBeenCalled();
  });
});
