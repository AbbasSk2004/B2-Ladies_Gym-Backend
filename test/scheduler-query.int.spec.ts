import { jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import postgres from "@prisma/orm-postgres/runtime";
import contractJson from "../prisma/contract.json";
import type { Contract } from "../prisma/contract.d";
import {
  loadConfiguration,
  type AppConfig,
} from "../src/core/config/app-config";
import type { PrismaService } from "../src/core/prisma/prisma.service";
import type { AutomationService } from "../src/domain/automation/automation.service";
import type { WhatsAppInboxService } from "../src/domain/whatsapp/whatsapp-inbox.service";
import type { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import type { SchedulerSyncService } from "../src/domain/automation/scheduler-sync.service";
import { AutomationSchedulerService } from "../src/domain/automation/automation-scheduler.service";

describe("authoritative scheduler wakeups", () => {
  const schema = `scheduler_test_${randomUUID().replaceAll("-", "")}`;
  let admin: Pool;
  let pool: Pool;
  let client: ReturnType<typeof postgres<Contract>>;
  let config: AppConfig;
  let service: AutomationSchedulerService;
  const taskDispatch = jest.fn<AutomationService["dispatchDue"]>();
  const inboxProcess = jest.fn<WhatsAppInboxService["processPending"]>();
  const outboxProcess = jest.fn<WhatsAppMessagingService["processPending"]>();

  beforeAll(async () => {
    const url = new URL(process.env["TEST_DATABASE_URL"]!);
    if (url.hostname !== "localhost" || url.pathname !== "/ladies_gym_test")
      throw new Error("Disposable localhost database required");
    admin = new Pool({ connectionString: url.toString() });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: url.toString(),
      options: `-c search_path=${schema}`,
    });
    await pool.query(`
      CREATE TABLE automation_tasks(id uuid PRIMARY KEY, status text, scheduled_at timestamptz, next_attempt_at timestamptz, locked_until timestamptz, attempts int DEFAULT 0);
      CREATE TABLE whatsapp_inbox(id uuid PRIMARY KEY, status text, next_attempt_at timestamptz, locked_until timestamptz);
      CREATE TABLE whatsapp_outbox(id uuid PRIMARY KEY, status text, kind text DEFAULT 'verification', attempts int DEFAULT 0, next_attempt_at timestamptz, locked_until timestamptz);
      CREATE INDEX task_due ON automation_tasks(next_attempt_at,scheduled_at,id) WHERE status='PENDING';
      CREATE INDEX task_lease ON automation_tasks(locked_until,id) WHERE status='PROCESSING';
      CREATE INDEX inbox_due ON whatsapp_inbox(status,next_attempt_at);
      CREATE INDEX outbox_due ON whatsapp_outbox(status,next_attempt_at);
    `);
    client = postgres<Contract>({ contractJson, pg: pool });
  });
  afterAll(async () => {
    if (client) await client.close();
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
  beforeEach(async () => {
    await pool.query(
      "TRUNCATE automation_tasks,whatsapp_inbox,whatsapp_outbox",
    );
    config = loadConfiguration();
    config.scheduler.enabled = true;
    config.automation.enabled = true;
    config.whatsapp.automationsEnabled = true;
    taskDispatch
      .mockReset()
      .mockResolvedValue({ claimed: 0, queued: 0, completed: 0 });
    inboxProcess.mockReset().mockResolvedValue();
    outboxProcess.mockReset().mockResolvedValue(0);
    service = new AutomationSchedulerService(
      { raw: client.raw, runtime: () => client.runtime() } as PrismaService,
      config,
      { dispatchDue: taskDispatch } as unknown as AutomationService,
      { processPending: inboxProcess } as unknown as WhatsAppInboxService,
      { processPending: outboxProcess } as unknown as WhatsAppMessagingService,
      {
        withoutNotifications: <T>(work: () => Promise<T>) => work(),
        lastSuccessAt: null,
        lastFailureAt: null,
      } as SchedulerSyncService,
    );
  });
  it("returns no alarm for an empty queue and no writes", async () => {
    expect(await service.schedule()).toEqual({
      enabled: true,
      nextWakeAt: null,
      work: { tasks: false, inbox: false, outbox: false },
    });
    const before = await service.status();
    expect(before.counts).toMatchObject({
      due: 0,
      activeLeases: 0,
      expiredLeases: 0,
      failed: 0,
      outboxFailures: 0,
    });
  });
  it("includes future tasks, retry dates and abandoned-claim boundaries", async () => {
    const later = new Date(Date.now() + 600_000).toISOString();
    const earlier = new Date(Date.now() + 60_000).toISOString();
    await pool.query(
      "INSERT INTO automation_tasks(id,status,scheduled_at,next_attempt_at) VALUES($1,'PENDING',$2,$2)",
      [randomUUID(), later],
    );
    await pool.query(
      "INSERT INTO whatsapp_inbox(id,status,next_attempt_at) VALUES($1,'PENDING',$2)",
      [randomUUID(), earlier],
    );
    expect((await service.schedule()).nextWakeAt).toBe(earlier);
    await pool.query("DELETE FROM whatsapp_inbox");
    await pool.query(
      "INSERT INTO automation_tasks(id,status,locked_until) VALUES($1,'PROCESSING',$2)",
      [randomUUID(), earlier],
    );
    expect((await service.schedule()).nextWakeAt).toBe(
      new Date(Date.parse(earlier) + 1).toISOString(),
    );
  });
  it("does not wake early for a deferred task retry", async () => {
    const due = new Date(Date.now() - 600_000).toISOString();
    const retry = new Date(Date.now() + 120_000).toISOString();
    await pool.query(
      "INSERT INTO automation_tasks(id,status,scheduled_at,next_attempt_at,attempts) VALUES($1,'PENDING',$2,$3,2)",
      [randomUUID(), due, retry],
    );
    expect(await service.schedule()).toMatchObject({
      nextWakeAt: retry,
      work: { tasks: false },
    });
  });
  it("selects the earliest executable task when due and retry timestamps differ", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const earlier = new Date(Date.now() + 60_000).toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    await pool.query(
      "INSERT INTO automation_tasks(id,status,scheduled_at,next_attempt_at) VALUES($1,'PENDING',$3,$4),($2,'PENDING',$5,$5)",
      [randomUUID(), randomUUID(), later, past, earlier],
    );
    expect((await service.schedule()).nextWakeAt).toBe(earlier);
  });
  it("excludes ambiguous and exhausted outbox sends while recovering SENDING leases", async () => {
    const due = new Date(Date.now() - 1_000).toISOString();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,status,next_attempt_at,attempts) VALUES($1,'UNKNOWN',$3,1),($2,'RETRY',$3,5)",
      [randomUUID(), randomUUID(), due],
    );
    expect((await service.schedule()).nextWakeAt).toBeNull();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,status,locked_until) VALUES($1,'SENDING',$2)",
      [randomUUID(), due],
    );
    expect((await service.schedule()).work.outbox).toBe(true);
  });
  it("keeps verification recovery eligible with messaging automations disabled", async () => {
    config.whatsapp.automationsEnabled = false;
    const due = new Date(Date.now() - 1000).toISOString();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,status,kind,next_attempt_at) VALUES($1,'PENDING','birthday',$2)",
      [randomUUID(), due],
    );
    expect((await service.schedule()).nextWakeAt).toBeNull();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,status,kind,next_attempt_at) VALUES($1,'RETRY','verification',$2)",
      [randomUUID(), due],
    );
    expect((await service.schedule()).work.outbox).toBe(true);
  });
  it("backs off blocked work instead of a tight alarm loop", async () => {
    const due = new Date(Date.now() - 1000).toISOString();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,status,next_attempt_at) VALUES($1,'PENDING',$2)",
      [randomUUID(), due],
    );
    const result = await service.dispatch();
    expect(outboxProcess).toHaveBeenCalledTimes(1);
    expect(Date.parse(result.nextWakeAt!) - Date.now()).toBeGreaterThan(55_000);
    expect(result.retryNotBefore).toBe(result.nextWakeAt);
    expect(taskDispatch).not.toHaveBeenCalled();
    expect(inboxProcess).not.toHaveBeenCalled();
  });
  it("drains newly queued messages through the existing bounded sender", async () => {
    const due = new Date(Date.now() - 1000).toISOString();
    await pool.query(
      "INSERT INTO automation_tasks(id,status,scheduled_at,next_attempt_at) VALUES($1,'PENDING',$2,$2)",
      [randomUUID(), due],
    );
    taskDispatch.mockResolvedValue({ claimed: 20, queued: 20, completed: 0 });
    const result = await service.dispatch();
    expect(taskDispatch).toHaveBeenCalledWith(20, expect.any(Date), {
      deadlineAt: expect.any(Number),
    });
    expect(outboxProcess).toHaveBeenCalledWith(expect.any(Date), {
      limit: 1,
      deadlineAt: expect.any(Number),
    });
    expect(Date.parse(result.nextWakeAt!)).toBeLessThan(Date.now());
    expect(result.retryNotBefore).toBeNull();
  });
});
