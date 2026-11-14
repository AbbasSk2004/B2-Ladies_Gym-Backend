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
import type { TxContext } from "../src/core/prisma/db";
import { AutomationService } from "../src/domain/automation/automation.service";
import { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import type { WhatsAppConnectionService } from "../src/domain/whatsapp/whatsapp-connection.service";
import {
  WhatsAppGraphError,
  type WhatsAppGraphClient,
} from "../src/domain/whatsapp/whatsapp-graph";

/** Raw business queries run against an isolated, disposable local schema; no migrations are applied. */
describe("event-created automation tasks", () => {
  const schema = `automation_test_${randomUUID().replaceAll("-", "")}`;
  const before = new Date("2026-11-10T06:00:00Z");
  const due = new Date("2026-11-17T06:00:00Z");
  const phone = "+96171111111";
  let admin: Pool;
  let pool: Pool;
  let client: ReturnType<typeof postgres<Contract>>;
  let prisma: PrismaService;
  let service: AutomationService;
  let messaging: WhatsAppMessagingService;
  let connection: WhatsAppConnectionService;
  let config: AppConfig;
  let memberId: string;
  const request = jest.fn<WhatsAppGraphClient["request"]>();

  beforeAll(async () => {
    const url = new URL(process.env["TEST_DATABASE_URL"]!);
    if (
      url.hostname !== "localhost" ||
      !url.pathname.toLowerCase().includes("test")
    ) {
      throw new Error(
        "Automation tests require a localhost disposable test database.",
      );
    }
    admin = new Pool({ connectionString: url.toString() });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: url.toString(),
      max: 8,
      options: `-c search_path=${schema}`,
    });
    await pool.query(`
      CREATE TABLE users(id uuid PRIMARY KEY,first_name text NOT NULL,phone_normalized text,role text DEFAULT 'MEMBER',status text DEFAULT 'ACTIVE');
      CREATE TABLE members(id uuid PRIMARY KEY,user_id uuid REFERENCES users(id),birth_date date,whatsapp_consent jsonb DEFAULT '{}',archived_at timestamptz);
      CREATE TABLE subscriptions(id uuid PRIMARY KEY,member_id uuid REFERENCES members(id),plan_id uuid,status text,
        starts_at timestamptz,ends_at timestamptz,paid_period_starts_at timestamptz,approved_at timestamptz,
        duration_days_at_purchase int DEFAULT 30,is_renewal bool DEFAULT false,plan_name_snapshot jsonb DEFAULT '{}',updated_at timestamptz);
      CREATE TABLE payments(id uuid PRIMARY KEY,member_id uuid,subscription_id uuid,purpose text,status text,paid_at timestamptz);
      CREATE TABLE notifications(id uuid PRIMARY KEY,member_id uuid,type text,dedupe_key text,data jsonb,UNIQUE(member_id,type,dedupe_key));
      CREATE TABLE whatsapp_outbox(id uuid PRIMARY KEY,dedupe_key text UNIQUE,member_id uuid,subscription_id uuid,kind text,
        recipient text,template_name text,parameters jsonb,expected_expiry timestamptz,status text DEFAULT 'PENDING',delivery_status text,sent_at timestamptz,
        message_id text,created_at timestamptz DEFAULT now(),next_attempt_at timestamptz DEFAULT now(),attempts int DEFAULT 0,
        claim_token uuid,locked_until timestamptz,last_error text,delivered_at timestamptz,read_at timestamptz);
      CREATE TABLE automation_tasks(id uuid PRIMARY KEY,idempotency_key varchar(192) UNIQUE NOT NULL,task_type text NOT NULL,
        member_id uuid NOT NULL REFERENCES members(id),subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
        scheduled_at timestamptz NOT NULL,next_attempt_at timestamptz NOT NULL,local_date date NOT NULL,time_zone text DEFAULT 'Asia/Beirut',
        payload jsonb NOT NULL DEFAULT '{}',status text NOT NULL DEFAULT 'PENDING',attempts int DEFAULT 0,claim_token uuid,locked_until timestamptz,
        outbox_id uuid UNIQUE REFERENCES whatsapp_outbox(id),created_at timestamptz DEFAULT now(),completed_at timestamptz,cancelled_at timestamptz,last_error text,
        CHECK(task_type IN('BIRTHDAY','MEMBERSHIP_REMINDER','MEMBERSHIP_EXPIRY')),
        CHECK(status IN('PENDING','PROCESSING','QUEUED','COMPLETED','CANCELLED','SUPPRESSED','FAILED')),CHECK(attempts>=0),CHECK(time_zone='Asia/Beirut'));
      CREATE INDEX automation_test_due ON automation_tasks(next_attempt_at,scheduled_at,id) WHERE status='PENDING';
      CREATE INDEX automation_test_leases ON automation_tasks(locked_until,id) WHERE status='PROCESSING';
    `);
    client = postgres<Contract>({ contractJson, pg: pool });
    prisma = {
      raw: client.raw,
      runtime: () => client.runtime(),
      runInTransaction: (work: (tx: TxContext) => Promise<unknown>) =>
        client.transaction(work),
    } as unknown as PrismaService;
  });
  afterAll(async () => {
    if (client) await client.close();
    if (pool) await pool.end();
    if (admin) {
      // The schema is generated above and contains only this suite's fixtures.
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await pool.query(
      "TRUNCATE automation_tasks,whatsapp_outbox,notifications,payments,subscriptions,members,users CASCADE",
    );
    config = { ...loadConfiguration(), env: "production" };
    config.automation.enabled = true;
    config.whatsapp.automationsEnabled = true;
    config.whatsapp.birthdayTemplateName = "birthday_test";
    config.whatsapp.membershipExpiryTemplateName = "expiry_test";
    service = new AutomationService(prisma, config);
    request
      .mockReset()
      .mockResolvedValue({ messages: [{ id: "wamid.mock-automation" }] });
    connection = {
      credentials: async () => ({
        accessToken: "mock-token",
        businessAccountId: "12345678901",
        phoneNumberId: "12345678902",
        expiresAt: "2030-01-01T00:00:00Z",
        coexistence: true,
        automationsEnabled: true,
      }),
      approvedTemplates: async () => [
        {
          name: "birthday_test",
          language: config.whatsapp.templateLanguage,
          status: "APPROVED",
          components: [{ type: "BODY", text: "Hello {{1}}" }],
        },
        {
          name: "expiry_test",
          language: config.whatsapp.templateLanguage,
          status: "APPROVED",
          components: [{ type: "BODY", text: "Hello {{1}} expires {{2}}" }],
        },
      ],
    } as unknown as WhatsAppConnectionService;
    messaging = new WhatsAppMessagingService(
      prisma,
      connection,
      { request } as unknown as WhatsAppGraphClient,
      config,
      service,
    );
    jest.spyOn(messaging, "signalPending").mockImplementation(() => {});
    memberId = await member();
  });

  async function member(birthday = "1990-11-17"): Promise<string> {
    const id = randomUUID();
    const userId = randomUUID();
    await pool.query(
      "INSERT INTO users(id,first_name,phone_normalized) VALUES($1,$2,$3)",
      [userId, "Sarah", phone],
    );
    await pool.query(
      "INSERT INTO members(id,user_id,birth_date,whatsapp_consent) VALUES($1,$2,$3,$4)",
      [id, userId, birthday, { phone, birthday: true, membershipExpiry: true }],
    );
    return id;
  }
  async function refresh(id = memberId, now = before) {
    await prisma.runInTransaction((tx) => service.refreshMember(id, tx, now));
  }
  async function tasks() {
    return (
      await pool.query(
        "SELECT *,local_date::text AS date FROM automation_tasks ORDER BY scheduled_at,id",
      )
    ).rows as {
      id: string;
      status: string;
      task_type: string;
      date: string;
      attempts: number;
      outbox_id: string | null;
      idempotency_key: string;
      scheduled_at: Date;
      last_error: string | null;
    }[];
  }
  async function complete(
    outboxId: string,
    status: string,
    delivery: string | null = null,
  ) {
    await pool.query(
      "UPDATE whatsapp_outbox SET status=$2,delivery_status=$3,sent_at=$4 WHERE id=$1",
      [outboxId, status, delivery, due],
    );
    await prisma.runInTransaction((tx) =>
      service.completeDelivery(outboxId, tx, due),
    );
  }
  async function subscription(
    options: {
      end?: string;
      start?: string;
      normalized?: boolean;
      paid?: boolean;
      plan?: string;
    } = {},
  ) {
    const id = randomUUID();
    const start = options.start ?? "2026-10-21T10:00:00Z";
    const end = options.end ?? "2026-11-20T10:00:00Z";
    await pool.query(
      `INSERT INTO subscriptions(id,member_id,plan_id,status,starts_at,ends_at,paid_period_starts_at,approved_at)
      VALUES($1,$2,$3,'ACTIVE',$4,$5,$6,$7)`,
      [
        id,
        memberId,
        options.plan ?? randomUUID(),
        start,
        end,
        options.normalized ? start : null,
        before,
      ],
    );
    if (options.paid !== false)
      await pool.query(
        "INSERT INTO payments(id,member_id,subscription_id,purpose,status,paid_at) VALUES($1,$2,$3,'MEMBERSHIP','PAID',$4)",
        [randomUUID(), memberId, id, before],
      );
    await prisma.runInTransaction((tx) =>
      service.scheduleMembership(id, tx, before),
    );
    return id;
  }

  it("creates two birthday occurrences under duplicate and concurrent business events, then replaces both changed dates", async () => {
    await Promise.all([refresh(), refresh(), refresh()]);
    expect((await tasks()).map((task) => task.date)).toEqual([
      "2026-11-17",
      "2027-11-17",
    ]);
    await pool.query("UPDATE members SET birth_date=$2 WHERE id=$1", [
      memberId,
      "1990-12-02",
    ]);
    await refresh();
    const rows = await tasks();
    expect(rows.map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "CANCELLED"],
      ["2026-12-02", "PENDING"],
      ["2027-11-17", "CANCELLED"],
      ["2027-12-02", "PENDING"],
    ]);
    expect(rows[1]!.scheduled_at.toISOString()).toBe(
      "2026-12-02T06:00:00.000Z",
    );
  });

  it("bootstraps existing members in bounded keyset pages and permits an idempotent restart", async () => {
    await member();
    await member();
    const first = await service.bootstrapMembers(2, null, before);
    expect(first).toMatchObject({ visited: 2, hasMore: true });
    expect(first.nextAfterId).not.toBeNull();
    const second = await service.bootstrapMembers(2, first.nextAfterId, before);
    expect(second).toEqual({ visited: 1, nextAfterId: null, hasMore: false });
    expect(await tasks()).toHaveLength(6);
    await service.bootstrapMembers(100, null, before);
    expect(await tasks()).toHaveLength(6);
  });

  it("persists both leap-day occurrences at 08:00 Beirut and reuses them after a reverted edit", async () => {
    await pool.query("UPDATE members SET birth_date='2000-02-29' WHERE id=$1", [
      memberId,
    ]);
    await refresh();
    const original = await tasks();
    expect(
      original.map((task) => [task.date, task.scheduled_at.toISOString()]),
    ).toEqual([
      ["2027-03-01", "2027-03-01T06:00:00.000Z"],
      ["2028-02-29", "2028-02-29T06:00:00.000Z"],
    ]);
    await pool.query("UPDATE members SET birth_date='2000-03-02' WHERE id=$1", [
      memberId,
    ]);
    await refresh();
    await pool.query("UPDATE members SET birth_date='2000-02-29' WHERE id=$1", [
      memberId,
    ]);
    await Promise.all([refresh(), refresh()]);
    const restored = (await tasks()).filter(
      (task) => task.status === "PENDING",
    );
    expect(restored.map((task) => task.id)).toEqual(
      original.map((task) => task.id),
    );
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2027-03-01", "PENDING"],
      ["2027-03-02", "CANCELLED"],
      ["2028-02-29", "PENDING"],
      ["2028-03-02", "CANCELLED"],
    ]);
  });

  it("refreshes a changed birthday snapshot that retains the same observed date and invalidates an old claim", async () => {
    await pool.query("UPDATE members SET birth_date='2000-02-29' WHERE id=$1", [
      memberId,
    ]);
    await refresh();
    const overlapping = (await tasks())[0]!;
    await pool.query(
      "UPDATE automation_tasks SET status='PROCESSING',claim_token=$2,locked_until=$3 WHERE id=$1",
      [overlapping.id, randomUUID(), "2027-03-01T06:02:00Z"],
    );
    await pool.query("UPDATE members SET birth_date='2000-03-01' WHERE id=$1", [
      memberId,
    ]);
    await refresh();
    expect(
      (
        await pool.query(
          "SELECT id,status,payload,claim_token,locked_until FROM automation_tasks WHERE id=$1",
          [overlapping.id],
        )
      ).rows[0],
    ).toEqual({
      id: overlapping.id,
      status: "PENDING",
      payload: { birthDate: "2000-03-01" },
      claim_token: null,
      locked_until: null,
    });
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2027-03-01", "PENDING"],
      ["2028-02-29", "CANCELLED"],
      ["2028-03-01", "PENDING"],
    ]);
    expect(
      await service.dispatchDue(1, new Date("2027-03-01T06:00:00Z")),
    ).toEqual({
      claimed: 1,
      queued: 1,
      completed: 0,
    });
  });

  it("bootstraps overdue ACTIVE periods and expires them once without a late reminder", async () => {
    const id = await subscription({ end: "2026-11-08T22:00:00Z" });
    await pool.query("TRUNCATE automation_tasks");
    await service.bootstrapMembers(100, null, before);
    expect((await tasks()).map((task) => task.task_type)).toEqual([
      "MEMBERSHIP_EXPIRY",
      "BIRTHDAY",
      "BIRTHDAY",
    ]);
    expect(await service.dispatchDue(20, before)).toEqual({
      claimed: 1,
      queued: 0,
      completed: 1,
    });
    expect(
      (await pool.query("SELECT status FROM subscriptions WHERE id=$1", [id]))
        .rows[0].status,
    ).toBe("EXPIRED");
    await service.dispatchDue(20, before);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM notifications WHERE type='MEMBERSHIP_EXPIRED'",
        )
      ).rows[0].total,
    ).toBe(1);
  });

  it("does not create a late greeting after 08:00 or reissue a greeting after completed delivery in that year", async () => {
    await refresh(memberId, new Date("2026-11-17T06:00:01Z"));
    expect((await tasks()).map((task) => task.date)).toEqual([
      "2027-11-17",
      "2028-11-17",
    ]);
    await pool.query("TRUNCATE automation_tasks");
    await refresh();
    await service.dispatchDue(1, due);
    await complete((await tasks())[0]!.outbox_id!, "SENT", "delivered");
    await pool.query("UPDATE members SET birth_date=$2 WHERE id=$1", [
      memberId,
      "1990-12-02",
    ]);
    await refresh(memberId, due);
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-12-02", "2028-12-02"]);
  });

  it("claims a due task once across concurrent triggers and reuses the durable outbox", async () => {
    await refresh();
    const results = await Promise.all([
      service.dispatchDue(20, due),
      service.dispatchDue(20, due),
      service.dispatchDue(20, due),
    ]);
    expect(results.reduce((sum, result) => sum + result.claimed, 0)).toBe(1);
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(1);
    expect((await tasks())[0]).toMatchObject({ status: "QUEUED", attempts: 1 });
    expect(await service.dispatchDue(20, due)).toEqual({
      claimed: 0,
      queued: 0,
      completed: 0,
    });
  });

  it.each(["pending", "queued", "retry"])(
    "preserves a registered same-day %s birthday across an unrelated profile refresh after 08:00",
    async (state) => {
      await refresh();
      if (state !== "pending") await service.dispatchDue(1, due);
      const original = await tasks();
      if (state === "retry")
        await pool.query(
          "UPDATE whatsapp_outbox SET status='RETRY' WHERE id=$1",
          [original[0]!.outbox_id],
        );
      await pool.query(
        "UPDATE users SET first_name='Sara' WHERE id=(SELECT user_id FROM members WHERE id=$1)",
        [memberId],
      );
      const later = new Date(due.getTime() + 60_000);
      await refresh(memberId, later);
      expect((await tasks()).map((task) => [task.id, task.status])).toEqual(
        original.map((task) => [task.id, task.status]),
      );
      if (state === "pending") await service.dispatchDue(1, later);
      expect(await messaging.processPending(later)).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]?.[2]?.body).toMatchObject({
        template: {
          components: [
            { type: "body", parameters: [{ type: "text", text: "Sara" }] },
          ],
        },
      });
      expect((await tasks()).map((task) => task.date)).toEqual([
        "2026-11-17",
        "2027-11-17",
      ]);
    },
  );

  it.each(["CANCELLED", "SUPPRESSED"])(
    "does not revive a %s birthday after 08:00 on the same business date",
    async (status) => {
      await refresh();
      const current = (await tasks())[0]!;
      await pool.query("UPDATE automation_tasks SET status=$2 WHERE id=$1", [
        current.id,
        status,
      ]);
      const later = new Date(due.getTime() + 60_000);
      await refresh(memberId, later);
      expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
        ["2026-11-17", status],
        ["2027-11-17", "PENDING"],
        ["2028-11-17", "PENDING"],
      ]);
      expect(await service.dispatchDue(20, later)).toEqual({
        claimed: 0,
        queued: 0,
        completed: 0,
      });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["connection", "automations"])(
    "marks the final outbox attempt FAILED when %s becomes unavailable after claim",
    async (failure) => {
      await refresh();
      await service.dispatchDue(1, due);
      const task = (await tasks())[0]!;
      await pool.query("UPDATE whatsapp_outbox SET attempts=4 WHERE id=$1", [
        task.outbox_id,
      ]);
      const available = (await connection.credentials())!;
      jest
        .spyOn(connection, "credentials")
        .mockResolvedValueOnce(available)
        .mockResolvedValueOnce(
          failure === "connection"
            ? null
            : { ...available, automationsEnabled: false },
        )
        .mockResolvedValue(available);
      expect(await messaging.processPending(due)).toBe(1);
      expect(
        (
          await pool.query(
            "SELECT status,attempts,last_error FROM whatsapp_outbox WHERE id=$1",
            [task.outbox_id],
          )
        ).rows[0],
      ).toEqual({
        status: "FAILED",
        attempts: 5,
        last_error:
          failure === "connection"
            ? "Connection unavailable"
            : "Automations disabled",
      });
      expect((await tasks()).find((row) => row.id === task.id)).toMatchObject({
        status: "FAILED",
        last_error: "DELIVERY_NOT_COMPLETED",
      });
      expect(
        await messaging.processPending(new Date(due.getTime() + 60_000)),
      ).toBe(0);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("reuses an already queued legacy birthday instead of materializing another message", async () => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,kind,recipient) VALUES($1,$2,$3,'birthday',$4)",
      [id, `birthday:${memberId}:2026`, memberId, phone],
    );
    await refresh();
    await service.dispatchDue(1, due);
    expect((await tasks())[0]!.outbox_id).toBe(id);
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(1);
  });

  it("integrates the real sender and delivery callback without treating accepted submission as completed delivery", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    expect(await messaging.processPending(due)).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await tasks())[0]!.status).toBe("QUEUED");
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "QUEUED"],
      ["2027-11-17", "PENDING"],
    ]);
    await Promise.all([
      messaging.applyStatus({
        id: "wamid.mock-automation",
        status: "delivered",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: outbox,
      }),
      messaging.applyStatus({
        id: "wamid.mock-automation",
        status: "read",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: outbox,
      }),
    ]);
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "COMPLETED"],
      ["2027-11-17", "PENDING"],
      ["2028-11-17", "PENDING"],
    ]);
    expect(
      (
        await pool.query(
          "SELECT delivery_status FROM whatsapp_outbox WHERE id=$1",
          [outbox],
        )
      ).rows[0].delivery_status,
    ).toBe("read");
  });

  it("rolls back callback persistence if task completion fails in the shared transaction", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    const completion = jest
      .spyOn(service, "completeDelivery")
      .mockRejectedValueOnce(new Error("injected task failure"));
    await expect(
      messaging.applyStatus({
        id: "wamid.atomic",
        status: "delivered",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: outbox,
      }),
    ).rejects.toThrow("injected task failure");
    expect(
      (
        await pool.query(
          "SELECT status,message_id,delivery_status FROM whatsapp_outbox WHERE id=$1",
          [outbox],
        )
      ).rows[0],
    ).toEqual({ status: "PENDING", message_id: null, delivery_status: null });
    expect((await tasks())[0]!.status).toBe("QUEUED");
    completion.mockRestore();
    await messaging.applyStatus({
      id: "wamid.atomic",
      status: "delivered",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    expect((await tasks())[0]!.status).toBe("COMPLETED");
  });

  it("keeps the prepared horizon unchanged for ambiguous submission until a real read callback and preserves delivery state against regression", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    request.mockRejectedValueOnce(
      new WhatsAppGraphError("TRANSPORT", false, true),
    );
    await messaging.processPending(due);
    expect(
      (
        await pool.query("SELECT status FROM whatsapp_outbox WHERE id=$1", [
          outbox,
        ])
      ).rows[0].status,
    ).toBe("UNKNOWN");
    expect((await tasks()).map((task) => task.date)).toEqual([
      "2026-11-17",
      "2027-11-17",
    ]);
    await messaging.applyStatus({
      id: "wamid.unknown",
      status: "sent",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    expect((await tasks()).map((task) => task.date)).toEqual([
      "2026-11-17",
      "2027-11-17",
    ]);
    await messaging.applyStatus({
      id: "wamid.unknown",
      status: "read",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    await messaging.applyStatus({
      id: "wamid.unknown",
      status: "failed",
      timestamp: String(due.getTime() / 1000),
    });
    expect(
      (
        await pool.query(
          "SELECT status,delivery_status FROM whatsapp_outbox WHERE id=$1",
          [outbox],
        )
      ).rows[0],
    ).toEqual({ status: "SENT", delivery_status: "read" });
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-11-17", "2028-11-17"]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("suppresses a cancelled task through the real sender before a provider request", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    await pool.query("UPDATE members SET whatsapp_consent='{}' WHERE id=$1", [
      memberId,
    ]);
    await refresh(memberId, due);
    await messaging.processPending(due);
    expect(request).not.toHaveBeenCalled();
    expect(
      (
        await pool.query("SELECT status FROM whatsapp_outbox WHERE id=$1", [
          outbox,
        ])
      ).rows[0].status,
    ).toBe("SUPPRESSED");
    expect((await tasks())[0]!.status).toBe("CANCELLED");
  });

  it("marks definite sender failure on the linked task without scheduling another year", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    request.mockRejectedValueOnce(
      new WhatsAppGraphError("RECIPIENT_INVALID", false, false),
    );
    await messaging.processPending(due);
    expect((await tasks())[0]!.status).toBe("FAILED");
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "FAILED"],
      ["2027-11-17", "PENDING"],
    ]);
  });

  it("does not bind one Meta message ID to a second callback row", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const first = (await tasks())[0]!.outbox_id!;
    const second = randomUUID();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,kind,recipient,parameters) VALUES($1,$2,$3,'birthday',$4,'[]')",
      [second, "second-callback-row", memberId, phone],
    );
    await messaging.applyStatus({
      id: "wamid.authoritative",
      status: "read",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: first,
    });
    await messaging.applyStatus({
      id: "wamid.authoritative",
      status: "delivered",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: second,
    });
    expect(
      (
        await pool.query(
          "SELECT message_id,status FROM whatsapp_outbox WHERE id=$1",
          [second],
        )
      ).rows[0],
    ).toEqual({ message_id: null, status: "PENDING" });
  });

  it("serializes conflicting parallel callback identities so one Meta message belongs to one outbox row", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const first = (await tasks())[0]!.outbox_id!;
    const second = randomUUID();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,kind,recipient,parameters) VALUES($1,$2,$3,'birthday',$4,'[]')",
      [second, "parallel-callback-row", memberId, phone],
    );
    await Promise.all([
      messaging.applyStatus({
        id: "wamid.parallel-owner",
        status: "read",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: first,
      }),
      messaging.applyStatus({
        id: "wamid.parallel-owner",
        status: "delivered",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: second,
      }),
    ]);
    const owners = (
      await pool.query(
        "SELECT id,delivery_status FROM whatsapp_outbox WHERE message_id='wamid.parallel-owner'",
      )
    ).rows;
    expect(owners).toHaveLength(1);
    expect(owners[0].delivery_status).toBe("read");
  });

  it("replaces a later same-year birthday after an old cancelled send receives delayed delivery confirmation", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const old = (await tasks())[0]!.outbox_id!;
    await pool.query(
      "UPDATE whatsapp_outbox SET status='UNKNOWN' WHERE id=$1",
      [old],
    );
    await pool.query("UPDATE members SET birth_date='1990-12-02' WHERE id=$1", [
      memberId,
    ]);
    await refresh(memberId, due);
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2026-12-02", "2027-12-02"]);
    await messaging.applyStatus({
      id: "wamid.delayed-old-date",
      status: "delivered",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: old,
    });
    expect((await tasks())[0]!.status).toBe("CANCELLED");
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-12-02", "2028-12-02"]);
  });

  it.each(["SENDING", "SENT", "UNKNOWN"])(
    "suppresses a changed later birthday in the same year while an old send remains %s",
    async (outboxStatus) => {
      await refresh();
      await service.dispatchDue(1, due);
      const old = (await tasks())[0]!.outbox_id!;
      await pool.query("UPDATE whatsapp_outbox SET status=$2 WHERE id=$1", [
        old,
        outboxStatus,
      ]);
      await pool.query(
        "UPDATE members SET birth_date='1990-12-02' WHERE id=$1",
        [memberId],
      );
      await refresh(memberId, due);
      await service.dispatchDue(1, new Date("2026-12-02T06:00:00Z"));
      expect(
        (await tasks()).find((task) => task.date === "2026-12-02"),
      ).toMatchObject({
        status: "SUPPRESSED",
        last_error: "BIRTHDAY_DELIVERY_UNCONFIRMED",
      });
      expect(
        (await tasks())
          .filter((task) => task.status === "PENDING")
          .map((task) => task.date),
      ).toEqual(["2027-12-02"]);
      expect(
        (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
          .rows[0].total,
      ).toBe(1);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("preserves the prepared next year without replenishing after an unconfirmed send, and replaces both dates on an explicit edit", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    await pool.query(
      "UPDATE whatsapp_outbox SET status='UNKNOWN' WHERE id=$1",
      [outbox],
    );
    await refresh(memberId, new Date(due.getTime() + 1000));
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "QUEUED"],
      ["2027-11-17", "PENDING"],
    ]);
    await pool.query("UPDATE members SET birth_date='1990-11-16' WHERE id=$1", [
      memberId,
    ]);
    await refresh(memberId, new Date(due.getTime() + 1000));
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-11-16", "2028-11-16"]);
  });

  it("uses a confirmed legacy delivery event to schedule the following year without a linked prior task", async () => {
    const outbox = randomUUID();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,kind,recipient,parameters,status) VALUES($1,$2,$3,'birthday',$4,'[]','UNKNOWN')",
      [outbox, `birthday:${memberId}:2026`, memberId, phone],
    );
    await messaging.applyStatus({
      id: "wamid.legacy-confirmed",
      status: "read",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    await messaging.applyStatus({
      id: "wamid.legacy-confirmed",
      status: "delivered",
      timestamp: String(due.getTime() / 1000),
    });
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2027-11-17", "PENDING"],
      ["2028-11-17", "PENDING"],
    ]);
  });

  it("reconciles a later conclusive delivery after a reported failure without creating duplicate recurrence", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    await messaging.applyStatus({
      id: "wamid.late-success",
      status: "failed",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    expect((await tasks())[0]!.status).toBe("FAILED");
    await messaging.applyStatus({
      id: "wamid.late-success",
      status: "read",
      timestamp: String(due.getTime() / 1000),
      biz_opaque_callback_data: outbox,
    });
    expect((await tasks())[0]!.status).toBe("COMPLETED");
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-11-17", "2028-11-17"]);
  });

  it("rechecks delivered yearly history before materializing a changed future birthday", async () => {
    await pool.query("UPDATE members SET birth_date='1990-12-02' WHERE id=$1", [
      memberId,
    ]);
    await refresh();
    await pool.query(
      "INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,kind,recipient,parameters,status,delivery_status,sent_at) VALUES($1,$2,$3,'birthday',$4,'[]','SENT','delivered',$5)",
      [randomUUID(), `birthday:${memberId}:2026`, memberId, phone, due],
    );
    await service.dispatchDue(1, new Date("2026-12-02T06:00:00Z"));
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-12-02", "2028-12-02"]);
    expect(
      (await tasks()).find((task) => task.date === "2026-12-02"),
    ).toMatchObject({
      status: "SUPPRESSED",
      last_error: "BIRTHDAY_ALREADY_DELIVERED",
    });
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(1);
  });

  it.each(["SENT", "UNKNOWN", "FAILED", "SUPPRESSED", "BLOCKED"])(
    "does not replenish the prepared birthday horizon for %s delivery",
    async (status) => {
      await refresh();
      await service.dispatchDue(1, due);
      await complete((await tasks())[0]!.outbox_id!, status);
      expect((await tasks()).map((task) => task.date)).toEqual([
        "2026-11-17",
        "2027-11-17",
      ]);
      expect((await tasks())[1]!.status).toBe("PENDING");
      expect((await tasks())[0]!.status).toBe(
        status === "FAILED"
          ? "FAILED"
          : ["SUPPRESSED", "BLOCKED"].includes(status)
            ? "SUPPRESSED"
            : "QUEUED",
      );
    },
  );

  it.each(["delivered", "read"])(
    "replenishes exactly two future birthdays only after %s confirmation",
    async (delivery) => {
      await refresh();
      await service.dispatchDue(1, due);
      const outbox = (await tasks())[0]!.outbox_id!;
      await Promise.all([
        complete(outbox, "SENT", delivery),
        complete(outbox, "SENT", delivery),
      ]);
      expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
        ["2026-11-17", "COMPLETED"],
        ["2027-11-17", "PENDING"],
        ["2028-11-17", "PENDING"],
      ]);
    },
  );

  it("cancels queued delivery on profile change without rewriting delivery history", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    await pool.query("UPDATE members SET whatsapp_consent='{}' WHERE id=$1", [
      memberId,
    ]);
    await refresh(memberId, due);
    expect(await service.isDeliveryCurrent(outbox, client.runtime())).toBe(
      false,
    );
    expect(
      (
        await pool.query("SELECT status FROM whatsapp_outbox WHERE id=$1", [
          outbox,
        ])
      ).rows[0].status,
    ).toBe("PENDING");
    await complete(outbox, "SENT", "delivered");
    expect((await tasks())[0]!.status).toBe("CANCELLED");
    expect((await tasks()).map((task) => [task.date, task.status])).toEqual([
      ["2026-11-17", "CANCELLED"],
      ["2027-11-17", "CANCELLED"],
    ]);
  });

  it("serializes a birthday edit against delivery confirmation without leaving a stale future occurrence", async () => {
    await refresh();
    await service.dispatchDue(1, due);
    const outbox = (await tasks())[0]!.outbox_id!;
    await pool.query(
      "UPDATE whatsapp_outbox SET status='SENT',delivery_status='delivered',sent_at=$2 WHERE id=$1",
      [outbox, due],
    );
    await Promise.all([
      prisma.runInTransaction(async (tx) => {
        await tx.execute(
          prisma.raw
            .sql`UPDATE members SET birth_date='1990-12-02' WHERE id=${memberId}::uuid`
            .affectedCount()
            .build(),
        );
        await service.refreshMember(memberId, tx, due);
      }),
      prisma.runInTransaction((tx) =>
        service.completeDelivery(outbox, tx, due),
      ),
    ]);
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2027-12-02", "2028-12-02"]);
  });

  it("recovers expired leases, respects retry backoff, and terminates exhausted work", async () => {
    await refresh();
    const id = (await tasks())[0]!.id;
    await pool.query(
      "UPDATE automation_tasks SET status='PROCESSING',claim_token=$2,locked_until=$3,attempts=1 WHERE id=$1",
      [id, randomUUID(), new Date(due.getTime() - 1)],
    );
    const run = jest
      .spyOn(prisma, "runInTransaction")
      .mockRejectedValueOnce(new Error("transient failure"));
    expect((await service.dispatchDue(1, due)).claimed).toBe(1);
    expect((await tasks())[0]).toMatchObject({
      status: "PENDING",
      attempts: 2,
      last_error: "DISPATCH_FAILED",
    });
    expect((await service.dispatchDue(1, due)).claimed).toBe(0);
    run.mockRestore();
    await pool.query(
      "UPDATE automation_tasks SET status='PROCESSING',locked_until=$2,attempts=5 WHERE id=$1",
      [id, new Date(due.getTime() - 1)],
    );
    await service.dispatchDue(1, due);
    expect((await tasks())[0]).toMatchObject({
      status: "FAILED",
      attempts: 6,
      last_error: "ATTEMPTS_EXHAUSTED",
    });
  });

  it("bounds due batches and leaves remaining work for the next invocation", async () => {
    for (let index = 0; index < 3; index++) await refresh(await member());
    expect(await service.dispatchDue(2, due)).toEqual({
      claimed: 2,
      queued: 2,
      completed: 0,
    });
    expect(
      (await tasks()).filter(
        (task) => task.status === "PENDING" && task.scheduled_at <= due,
      ),
    ).toHaveLength(1);
    expect(
      (await tasks()).filter(
        (task) => task.status === "PENDING" && task.scheduled_at > due,
      ),
    ).toHaveLength(3);
  });

  it("leaves due tasks unclaimed when the dispatch request budget has elapsed", async () => {
    await refresh();
    expect(
      await service.dispatchDue(20, due, { deadlineAt: Date.now() - 1 }),
    ).toEqual({ claimed: 0, queued: 0, completed: 0 });
    expect(
      (await tasks()).map((task) => [task.date, task.status, task.attempts]),
    ).toEqual([
      ["2026-11-17", "PENDING", 0],
      ["2027-11-17", "PENDING", 0],
    ]);
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(0);
  });

  it("suppresses a missed date and rechecks inactivity and consent at execution", async () => {
    await refresh();
    await service.dispatchDue(1, new Date("2026-11-18T06:00:00Z"));
    expect((await tasks())[0]).toMatchObject({
      status: "SUPPRESSED",
      last_error: "OCCURRENCE_MISSED",
    });
    await pool.query("TRUNCATE automation_tasks");
    await refresh();
    await pool.query("UPDATE users SET status='SUSPENDED'");
    await service.dispatchDue(1, due);
    expect((await tasks())[0]).toMatchObject({
      status: "SUPPRESSED",
      last_error: "MEMBER_INELIGIBLE",
    });
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(0);
  });

  it("creates a paid membership reminder at 08:00 and expires only after the full legacy end date", async () => {
    const id = await subscription({ end: "2026-11-19T22:00:00Z" }); // Legacy midnight on November 20.
    const rows = await tasks();
    expect(
      rows.map((task) => [
        task.task_type,
        task.date,
        task.scheduled_at.toISOString(),
      ]),
    ).toEqual([
      ["MEMBERSHIP_REMINDER", "2026-11-17", "2026-11-17T06:00:00.000Z"],
      ["MEMBERSHIP_EXPIRY", "2026-11-20", "2026-11-20T22:00:00.000Z"],
    ]);
    expect((await service.dispatchDue(1, due)).queued).toBe(1);
    await service.dispatchDue(20, new Date("2026-11-20T21:59:59Z"));
    expect(
      (await pool.query("SELECT status FROM subscriptions WHERE id=$1", [id]))
        .rows[0].status,
    ).toBe("ACTIVE");
    expect(
      (await service.dispatchDue(20, new Date("2026-11-20T22:00:00Z")))
        .completed,
    ).toBe(1);
    expect(
      (await pool.query("SELECT status FROM subscriptions WHERE id=$1", [id]))
        .rows[0].status,
    ).toBe("EXPIRED");
    expect(
      (
        await pool.query("SELECT type FROM notifications ORDER BY type")
      ).rows.map((row) => row.type),
    ).toEqual(["MEMBERSHIP_EXPIRED", "MEMBERSHIP_EXPIRING"]);
  });

  it("preserves today's registered reminder after a profile edit and never revives a cancelled late reminder", async () => {
    const id = await subscription();
    const afterEight = new Date("2026-11-17T07:00:00Z");
    const original = (await tasks()).find(
      (task) => task.task_type === "MEMBERSHIP_REMINDER",
    )!;
    await refresh(memberId, afterEight);
    expect(
      (await tasks()).find((task) => task.id === original.id),
    ).toMatchObject({
      status: "PENDING",
    });
    await service.dispatchDue(20, afterEight);
    const queued = (await tasks()).find((task) => task.id === original.id)!;
    expect(queued.status).toBe("QUEUED");
    await refresh(memberId, afterEight);
    expect(
      (await tasks()).find((task) => task.id === original.id),
    ).toMatchObject({
      status: "QUEUED",
      outbox_id: queued.outbox_id,
    });
    await prisma.runInTransaction((tx) =>
      service.cancelMembership(id, tx, afterEight),
    );
    await refresh(memberId, afterEight);
    expect(
      (await tasks()).find((task) => task.id === original.id),
    ).toMatchObject({
      status: "CANCELLED",
    });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM whatsapp_outbox WHERE kind='membership-expiry'",
        )
      ).rows[0].total,
    ).toBe(1);
  });

  it("reuses a persisted legacy reminder for the same period while creating the in-app warning", async () => {
    const id = await subscription();
    const outboxId = randomUUID();
    await pool.query(
      `INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,subscription_id,kind,recipient,template_name,parameters,expected_expiry)
       VALUES($1,$2,$3,$4,'membership-expiry',$5,'expiry_test','["Sarah","2026-11-20"]',$6)`,
      [
        outboxId,
        `membership-expiry:${id}:3-days`,
        memberId,
        id,
        phone,
        "2026-11-20T10:00:00Z",
      ],
    );
    await service.dispatchDue(1, due);
    expect(
      (await tasks()).find((task) => task.task_type === "MEMBERSHIP_REMINDER"),
    ).toMatchObject({ status: "QUEUED", outbox_id: outboxId });
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(1);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM notifications WHERE type='MEMBERSHIP_EXPIRING'",
        )
      ).rows[0].total,
    ).toBe(1);
  });

  it.each([
    { normalized: false, end: "2026-11-19T22:00:00Z" },
    { normalized: true, end: "2026-11-20T22:00:00Z" },
  ])(
    "sends and completes a membership reminder with midnight marker $normalized through the real sender",
    async (period) => {
      await subscription(period);
      await service.dispatchDue(1, due);
      const reminder = (await tasks()).find(
        (task) => task.task_type === "MEMBERSHIP_REMINDER",
      )!;
      expect(await messaging.processPending(due)).toBe(1);
      expect(request.mock.calls[0]?.[2]?.body).toMatchObject({
        template: {
          name: "expiry_test",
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
      expect(
        (await tasks()).find((task) => task.id === reminder.id)!.status,
      ).toBe("QUEUED");
      await messaging.applyStatus({
        id: "wamid.mock-automation",
        status: "read",
        timestamp: String(due.getTime() / 1000),
        biz_opaque_callback_data: reminder.outbox_id,
      });
      expect(
        (await tasks()).find((task) => task.id === reminder.id)!.status,
      ).toBe("COMPLETED");
      expect(
        (await tasks()).filter((task) => task.task_type === "BIRTHDAY"),
      ).toHaveLength(0);
    },
  );

  it("uses the explicit marker for new midnight boundaries and replaces tasks when the period changes", async () => {
    const id = await subscription({
      end: "2026-11-20T22:00:00Z",
      normalized: true,
    });
    expect((await tasks()).map((task) => task.date)).toEqual([
      "2026-11-17",
      "2026-11-20",
    ]);
    await pool.query("UPDATE subscriptions SET ends_at=$2 WHERE id=$1", [
      id,
      "2026-12-20T22:00:00Z",
    ]);
    await prisma.runInTransaction((tx) =>
      service.scheduleMembership(id, tx, before),
    );
    expect(
      (await tasks())
        .filter((task) => task.status === "PENDING")
        .map((task) => task.date),
    ).toEqual(["2026-12-17", "2026-12-20"]);
    expect(
      (await tasks()).filter((task) => task.status === "CANCELLED"),
    ).toHaveLength(2);
  });

  it("cancels the old different-plan reminder only for an approved paid consecutive renewal", async () => {
    const previous = await subscription();
    const renewal = await subscription({
      start: "2026-11-20T22:00:00Z",
      end: "2026-12-21T22:00:00Z",
      normalized: true,
    });
    const rows = (
      await pool.query(
        "SELECT subscription_id,status FROM automation_tasks WHERE task_type='MEMBERSHIP_REMINDER' ORDER BY scheduled_at",
      )
    ).rows;
    expect(rows).toEqual([
      { subscription_id: previous, status: "CANCELLED" },
      { subscription_id: renewal, status: "PENDING" },
    ]);
    // A later consent/profile event must not revive the superseded occurrence.
    await refresh();
    expect(
      (
        await pool.query(
          "SELECT status FROM automation_tasks WHERE subscription_id=$1 AND task_type='MEMBERSHIP_REMINDER'",
          [previous],
        )
      ).rows[0].status,
    ).toBe("CANCELLED");
    await service.dispatchDue(20, due);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM whatsapp_outbox WHERE kind='membership-expiry'",
        )
      ).rows[0].total,
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS total FROM notifications WHERE type='MEMBERSHIP_EXPIRING'",
        )
      ).rows[0].total,
    ).toBe(0);
  });

  it.each(["consent", "phone", "configuration", "template", "unpaid"])(
    "completes the in-app reminder once without WhatsApp when %s prevents delivery",
    async (reason) => {
      if (reason === "consent")
        await pool.query("UPDATE members SET whatsapp_consent='{}'");
      if (reason === "phone")
        await pool.query("UPDATE users SET phone_normalized=NULL");
      if (reason === "configuration")
        config.whatsapp.automationsEnabled = false;
      if (reason === "template")
        config.whatsapp.membershipExpiryTemplateName = "";
      const id = await subscription({ paid: reason !== "unpaid" });
      expect((await tasks()).map((task) => task.task_type)).toEqual([
        "MEMBERSHIP_REMINDER",
        "MEMBERSHIP_EXPIRY",
      ]);
      expect(await service.dispatchDue(1, due)).toEqual({
        claimed: 1,
        queued: 0,
        completed: 1,
      });
      await service.dispatchDue(1, due);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS total FROM notifications WHERE type='MEMBERSHIP_EXPIRING' AND dedupe_key=$1",
            [id],
          )
        ).rows[0].total,
      ).toBe(1);
      expect(
        (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
          .rows[0].total,
      ).toBe(0);
    },
  );

  it("rechecks a confirmed consecutive renewal before creating either reminder channel", async () => {
    const id = await subscription();
    const renewalId = randomUUID();
    await pool.query(
      `INSERT INTO subscriptions(id,member_id,plan_id,status,starts_at,ends_at,paid_period_starts_at,approved_at)
        SELECT $1,member_id,$2,'ACTIVE',($3)::timestamptz,($4)::timestamptz,($3)::timestamptz,$5 FROM subscriptions WHERE id=$6`,
      [
        renewalId,
        randomUUID(),
        "2026-11-20T22:00:00Z",
        "2026-12-20T22:00:00Z",
        before,
        id,
      ],
    );
    await pool.query(
      "INSERT INTO payments(id,member_id,subscription_id,purpose,status,paid_at) VALUES($1,$2,$3,'MEMBERSHIP','PAID',$4)",
      [randomUUID(), memberId, renewalId, before],
    );
    await service.dispatchDue(1, due);
    expect(
      (await tasks()).find((task) => task.task_type === "MEMBERSHIP_REMINDER"),
    ).toMatchObject({ status: "SUPPRESSED", last_error: "RENEWED_OR_CHANGED" });
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM notifications"))
        .rows[0].total,
    ).toBe(0);
    expect(
      (await pool.query("SELECT count(*)::int AS total FROM whatsapp_outbox"))
        .rows[0].total,
    ).toBe(0);
  });

  it("serializes profile refresh with subscription scheduling without blocking the member foreign key", async () => {
    const id = await subscription();
    await pool.query("TRUNCATE automation_tasks");
    await pool.query("UPDATE members SET birth_date=NULL");
    let subscriptionLocked!: () => void;
    let memberLocked!: () => void;
    const subscriptionReady = new Promise<void>((resolve) => {
      subscriptionLocked = resolve;
    });
    const memberReady = new Promise<void>((resolve) => {
      memberLocked = resolve;
    });
    const internals = service as unknown as {
      lockMember(tx: TxContext, id: string): Promise<void>;
    };
    const original = internals.lockMember.bind(service);
    jest
      .spyOn(internals, "lockMember")
      .mockImplementation(async (tx, member) => {
        await original(tx, member);
        memberLocked();
      });
    const limitStatement = (tx: TxContext) =>
      tx.query(
        prisma.raw
          .sql`SELECT set_config('statement_timeout','3000',true) AS timeout`
          .returnsRow({ timeout: "pg/text@1" })
          .build(),
      );
    const scheduling = prisma.runInTransaction(async (tx) => {
      await limitStatement(tx);
      await tx.query(
        prisma.raw
          .sql`SELECT id FROM subscriptions WHERE id=${id}::uuid FOR UPDATE`
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
      subscriptionLocked();
      await memberReady;
      await service.scheduleMembership(id, tx, before);
    });
    await subscriptionReady;
    const profile = prisma.runInTransaction(async (tx) => {
      await limitStatement(tx);
      await service.refreshMember(memberId, tx, before);
    });
    await Promise.all([scheduling, profile]);
    expect((await tasks()).map((task) => task.task_type)).toEqual([
      "MEMBERSHIP_REMINDER",
      "MEMBERSHIP_EXPIRY",
    ]);
    expect((await tasks()).every((task) => task.status === "PENDING")).toBe(
      true,
    );
  });

  it("creates both membership notification tasks for an unpaid period and honors cancellation", async () => {
    const id = await subscription({ paid: false });
    expect((await tasks()).map((task) => task.task_type)).toEqual([
      "MEMBERSHIP_REMINDER",
      "MEMBERSHIP_EXPIRY",
    ]);
    await prisma.runInTransaction((tx) =>
      service.cancelMembership(id, tx, before),
    );
    expect((await tasks()).every((task) => task.status === "CANCELLED")).toBe(
      true,
    );
  });

  it("performs no task query while the activation flag is disabled", async () => {
    config.automation.enabled = false;
    const query = jest.spyOn(prisma, "runtime");
    const tx = { query: jest.fn(), execute: jest.fn() } as unknown as TxContext;
    await service.refreshMember(memberId, tx, before);
    await service.scheduleMembership(randomUUID(), tx, before);
    await service.cancelMembership(randomUUID(), tx, before);
    await service.completeDelivery(randomUUID(), tx, before);
    expect(await service.bootstrapMembers(100, null, before)).toEqual({
      visited: 0,
      nextAfterId: null,
      hasMore: false,
    });
    expect(await service.isDeliveryCurrent(randomUUID(), tx)).toBe(true);
    expect(await service.dispatchDue(20, due)).toEqual({
      claimed: 0,
      queued: 0,
      completed: 0,
    });
    expect(query).not.toHaveBeenCalled();
    expect(tx.query).not.toHaveBeenCalled();
    expect(tx.execute).not.toHaveBeenCalled();
  });
});
