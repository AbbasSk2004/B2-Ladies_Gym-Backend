import { Inject, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { PrismaService } from "../../core/prisma/prisma.service";
import type { TxContext } from "../../core/prisma/db";
import { normalizePhone } from "../../core/util/normalize";
import {
  hasWhatsAppConsent,
  isBirthdayToday,
  isMembershipReminderEligible,
} from "../memberships/membership-whatsapp";
import {
  businessDate,
  birthdayHorizon,
  birthdayInYear,
  expirationDate,
  membershipReminder,
  occurrenceOn,
  type BusinessOccurrence,
} from "./automation-time";
import { effectiveSubscriptionEnd } from "../memberships/subscription-period";
import { SchedulerSyncService } from "./scheduler-sync.service";

type TaskType = "BIRTHDAY" | "MEMBERSHIP_REMINDER" | "MEMBERSHIP_EXPIRY";
interface Task {
  id: string;
  idempotencyKey: string;
  taskType: string;
  memberId: string;
  subscriptionId: string | null;
  localDate: string;
  payload: unknown;
  attempts: number;
}
interface MemberSnapshot {
  memberId: string;
  birthDate: string | null;
  firstName: string;
  phone: string | null;
  consent: unknown;
  active: boolean;
}
interface NewTask {
  key: string;
  type: TaskType;
  memberId: string;
  subscriptionId?: string;
  occurrence: BusinessOccurrence;
  payload: Record<string, unknown>;
}
const MAX_ATTEMPTS = 5;
const TASK_SHAPE = {
  id: "pg/uuid@1",
  idempotencyKey: "pg/text@1",
  taskType: "pg/text@1",
  memberId: "pg/uuid@1",
  subscriptionId: { codecId: "pg/uuid@1", nullable: true },
  localDate: "pg/text@1",
  payload: "pg/jsonb@1",
  attempts: "pg/int4@1",
} as const;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Future business occurrences only. Existing whatsapp_outbox remains the sole delivery queue. */
@Injectable()
export class AutomationService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly scheduler?: SchedulerSyncService,
  ) {}

  private get enabled(): boolean {
    return this.config.automation.enabled;
  }

  /** Explicit one-time migration preparation, never registered as a job or startup scan. */
  async bootstrapMembers(
    limit = 100,
    afterId: string | null = null,
    now = new Date(),
  ): Promise<{
    visited: number;
    nextAfterId: string | null;
    hasMore: boolean;
  }> {
    if (!this.enabled) return { visited: 0, nextAfterId: null, hasMore: false };
    const bounded = Math.max(
      1,
      Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 100),
    );
    const rows = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      SELECT id FROM members WHERE (${afterId === null} OR id>NULLIF(${afterId ?? ""},'')::uuid)
      ORDER BY id LIMIT ${bounded + 1}
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    const selected = rows.slice(0, bounded);
    for (const member of selected) {
      await this.prisma.runInTransaction((tx) =>
        this.refreshMember(member.id, tx, now),
      );
    }
    const hasMore = rows.length > bounded;
    return {
      visited: selected.length,
      nextAfterId: hasMore ? selected[selected.length - 1]!.id : null,
      hasMore,
    };
  }

  /** Called inside the profile/account transaction, including consent, phone and status changes. */
  async refreshMember(
    memberId: string,
    tx: TxContext,
    now = new Date(),
  ): Promise<void> {
    if (!this.enabled) return;
    this.scheduler?.afterCommit(tx);
    await this.lockMember(tx, memberId);
    const member = await this.member(tx, memberId);
    const birthdays: NewTask[] = [];
    const keepBirthdayKeys: string[] = [];
    if (
      member?.active &&
      member.birthDate &&
      hasWhatsAppConsent(member.consent, member.phone, "birthday")
    ) {
      const deliveredYear = await this.latestBirthdayDelivery(tx, memberId);
      let occurrences = birthdayHorizon(
        member.birthDate,
        now,
        deliveredYear ?? undefined,
      );
      // A profile refresh after 08:00 must not cancel an already registered
      // same-day greeting that is still waiting for dispatch or delivery.
      // An absent/cancelled/suppressed occurrence never becomes a late greeting.
      const today = businessDate(now).toString();
      if (
        isBirthdayToday(member.birthDate, now) &&
        occurrences[0].localDate !== today
      ) {
        const [current] = await tx.query(
          this.prisma.raw.sql`
          SELECT scheduled_at::text AS "scheduledAt" FROM automation_tasks
          WHERE member_id=${memberId}::uuid AND task_type='BIRTHDAY' AND local_date=${today}::date
            AND status IN('PENDING','PROCESSING','QUEUED') AND payload->>'birthDate'=${member.birthDate}
          ORDER BY scheduled_at,id LIMIT 1
        `
            .returnsRow({ scheduledAt: "pg/text@1" })
            .build(),
        );
        if (current)
          occurrences = birthdayHorizon(
            member.birthDate,
            new Date(current.scheduledAt),
            deliveredYear ?? undefined,
          );
      }
      const unconfirmed = await this.unconfirmedBirthday(tx, memberId);
      const unresolved = unconfirmed && unconfirmed.year > (deliveredYear ?? 0);
      const unchangedUnconfirmed =
        unresolved && unconfirmed.birthDate === member.birthDate;
      const horizonYearLimit =
        unresolved && (unchangedUnconfirmed || unconfirmed.birthDate === null)
          ? unconfirmed.year + (unchangedUnconfirmed ? 1 : 0)
          : Infinity;
      // An accepted/ambiguous send is not completion. Keep its already prepared
      // following year, but do not replenish the horizon from a profile refresh.
      // Legacy sends without a birthday snapshot remain conservative.
      if (unchangedUnconfirmed)
        keepBirthdayKeys.push(
          this.birthdayKey(
            memberId,
            birthdayInYear(member.birthDate, unconfirmed.year),
          ),
        );
      for (const occurrence of occurrences) {
        if (Number(occurrence.localDate.slice(0, 4)) > horizonYearLimit)
          continue;
        birthdays.push({
          key: this.birthdayKey(memberId, occurrence),
          type: "BIRTHDAY",
          memberId,
          occurrence,
          payload: { birthDate: member.birthDate },
        });
      }
    }
    await this.cancelOther(
      tx,
      memberId,
      "BIRTHDAY",
      [...keepBirthdayKeys, ...birthdays.map((birthday) => birthday.key)],
      now,
    );
    for (const birthday of birthdays) await this.insert(tx, birthday);

    // This is a targeted member lookup on a business change, never a scan of every member.
    const subscriptions = await tx.query(
      this.prisma.raw.sql`
      SELECT id FROM subscriptions WHERE member_id=${memberId}::uuid AND status='ACTIVE' ORDER BY id
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    for (const subscription of subscriptions)
      await this.scheduleMembership(subscription.id, tx, now);
    if (!member?.active)
      await this.cancelOther(tx, memberId, "MEMBERSHIP_REMINDER", [], now);
  }

  /** Payment activation/admin period edits call this in their existing transaction. */
  async scheduleMembership(
    subscriptionId: string,
    tx: TxContext,
    now = new Date(),
  ): Promise<void> {
    if (!this.enabled) return;
    this.scheduler?.afterCommit(tx);
    const [subscription] = await tx.query(
      this.prisma.raw.sql`
      SELECT id,member_id AS "memberId",ends_at::text AS "endsAt",paid_period_starts_at::text AS "paidPeriodStartsAt",status,
        EXISTS(SELECT 1 FROM payments p WHERE p.subscription_id=s.id AND p.member_id=s.member_id
          AND p.purpose='MEMBERSHIP' AND p.status='PAID' AND p.paid_at IS NOT NULL) AS paid
      FROM subscriptions s WHERE id=${subscriptionId}::uuid FOR UPDATE OF s
    `
        .returnsRow({
          id: "pg/uuid@1",
          memberId: "pg/uuid@1",
          endsAt: { codecId: "pg/text@1", nullable: true },
          paidPeriodStartsAt: { codecId: "pg/text@1", nullable: true },
          status: "pg/text@1",
          paid: "pg/bool@1",
        })
        .build(),
    );
    if (!subscription) return;
    if (subscription.status !== "ACTIVE" || !subscription.endsAt) {
      await this.cancelMembership(subscriptionId, tx, now);
      return;
    }
    const expectedExpiry = new Date(subscription.endsAt).toISOString();
    const expiryKey = `membership-expiry:${subscriptionId}:${expectedExpiry}`;
    const reminderKey = `membership-reminder:${subscriptionId}:${expectedExpiry}`;
    if (subscription.paid)
      await this.cancelRenewedReminders(subscriptionId, tx, now);
    await this.cancelSubscriptionOther(
      tx,
      subscriptionId,
      expiryKey,
      reminderKey,
      now,
    );
    await this.insert(tx, {
      key: expiryKey,
      type: "MEMBERSHIP_EXPIRY",
      memberId: subscription.memberId,
      subscriptionId,
      occurrence: {
        ...occurrenceOn(
          expirationDate(
            expectedExpiry,
            Boolean(subscription.paidPeriodStartsAt),
          ),
        ),
        scheduledAt: effectiveSubscriptionEnd(
          expectedExpiry,
          subscription.paidPeriodStartsAt,
        ).toISOString(),
      },
      payload: { expectedExpiry },
    });
    const member = await this.member(tx, subscription.memberId);
    const reminder = membershipReminder(
      expectedExpiry,
      Boolean(subscription.paidPeriodStartsAt),
    );
    let registeredToday = false;
    if (
      Date.parse(reminder.scheduledAt) < now.getTime() &&
      reminder.localDate === businessDate(now).toString()
    ) {
      // A profile edit after 08:00 must preserve an already registered reminder
      // for today. Never create or revive an absent/cancelled late reminder.
      const [current] = await tx.query(
        this.prisma.raw.sql`
        SELECT id FROM automation_tasks WHERE idempotency_key=${reminderKey}
          AND status IN('PENDING','PROCESSING','QUEUED') AND payload->>'expectedExpiry'=${expectedExpiry}
      `
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
      registeredToday = Boolean(current);
    }
    if (
      member?.active &&
      (Date.parse(reminder.scheduledAt) >= now.getTime() || registeredToday) &&
      (await isMembershipReminderEligible(
        { raw: this.prisma.raw, runtime: () => tx },
        subscriptionId,
        expectedExpiry,
        registeredToday ? now : new Date(reminder.scheduledAt),
      ))
    ) {
      await this.insert(tx, {
        key: reminderKey,
        type: "MEMBERSHIP_REMINDER",
        memberId: subscription.memberId,
        subscriptionId,
        occurrence: reminder,
        payload: { expectedExpiry },
      });
    } else {
      await this.cancelSubscriptionOther(
        tx,
        subscriptionId,
        expiryKey,
        null,
        now,
      );
    }
  }

  async cancelMembership(
    subscriptionId: string,
    tx: TxContext,
    now = new Date(),
  ): Promise<void> {
    if (!this.enabled) return;
    this.scheduler?.afterCommit(tx);
    await this.cancelSubscriptionOther(tx, subscriptionId, null, null, now);
  }

  /** A selected authenticated execution trigger calls this; the module registers no timer. */
  async dispatchDue(
    limit = 20,
    now = new Date(),
    options: { deadlineAt?: number } = {},
  ): Promise<{ claimed: number; queued: number; completed: number }> {
    const result = { claimed: 0, queued: 0, completed: 0 };
    if (!this.enabled) return result;
    const bounded = Math.max(
      1,
      Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 20),
    );
    for (let index = 0; index < bounded; index++) {
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
        break;
      const token = randomUUID();
      const [task] = await this.prisma.runtime().query(
        this.prisma.raw.sql`
        WITH due AS (
          SELECT id FROM automation_tasks WHERE scheduled_at<=${now.toISOString()}::timestamptz
            AND ((status='PENDING' AND next_attempt_at<=${now.toISOString()}::timestamptz)
              OR (status='PROCESSING' AND locked_until<${now.toISOString()}::timestamptz))
          ORDER BY next_attempt_at,scheduled_at,id FOR UPDATE SKIP LOCKED LIMIT 1
        ) UPDATE automation_tasks t SET status='PROCESSING',claim_token=${token}::uuid,
          locked_until=${now.toISOString()}::timestamptz+interval '2 minutes',attempts=attempts+1
          FROM due WHERE t.id=due.id
          RETURNING t.id,t.idempotency_key AS "idempotencyKey",t.task_type AS "taskType",t.member_id AS "memberId",
            t.subscription_id AS "subscriptionId",t.local_date::text AS "localDate",t.payload,t.attempts
      `
          .returnsRow(TASK_SHAPE)
          .build(),
      );
      if (!task) break;
      result.claimed++;
      try {
        const outcome = await this.prisma.runInTransaction((tx) =>
          this.process(task, token, tx, now),
        );
        if (outcome === "QUEUED") result.queued++;
        if (outcome === "COMPLETED") result.completed++;
      } catch {
        await this.prisma.runtime().execute(
          this.prisma.raw.sql`
          UPDATE automation_tasks SET status=${task.attempts >= MAX_ATTEMPTS ? "FAILED" : "PENDING"},
            next_attempt_at=${now.toISOString()}::timestamptz+make_interval(secs=>${Math.min(3600, 30 * 2 ** task.attempts)}),
            claim_token=NULL,locked_until=NULL,last_error='DISPATCH_FAILED'
          WHERE id=${task.id}::uuid AND status='PROCESSING' AND claim_token=${token}::uuid
        `
            .affectedCount()
            .build(),
        );
      }
    }
    return result;
  }

  private async process(
    task: Task,
    token: string,
    tx: TxContext,
    now: Date,
  ): Promise<string> {
    const payload = object(task.payload);
    // Membership work locks its period before its task, matching activation.
    // It must not hold a task lock while waiting for a renewing subscription.
    if (task.taskType !== "BIRTHDAY" && task.subscriptionId) {
      await tx.query(
        this.prisma.raw
          .sql`SELECT id FROM subscriptions WHERE id=${task.subscriptionId}::uuid FOR UPDATE`
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
    } else {
      await this.lockMember(tx, task.memberId);
    }
    const [owned] = await tx.query(
      this.prisma.raw.sql`
      SELECT id FROM automation_tasks WHERE id=${task.id}::uuid AND status='PROCESSING'
        AND claim_token=${token}::uuid AND locked_until>${now.toISOString()}::timestamptz FOR UPDATE
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    if (!owned) return "CANCELLED";
    if (task.attempts > MAX_ATTEMPTS)
      return this.finish(tx, task.id, "FAILED", "ATTEMPTS_EXHAUSTED", now);
    if (task.taskType === "MEMBERSHIP_EXPIRY") {
      const [expired] = await tx.query(
        this.prisma.raw.sql`
        UPDATE subscriptions SET status='EXPIRED',updated_at=${now.toISOString()}::timestamptz
        WHERE id=NULLIF(${task.subscriptionId ?? ""},'')::uuid AND status='ACTIVE'
          AND ends_at=NULLIF(${typeof payload.expectedExpiry === "string" ? payload.expectedExpiry : ""},'')::timestamptz
          AND (CASE WHEN paid_period_starts_at IS NOT NULL THEN ends_at
            ELSE (((ends_at AT TIME ZONE 'Asia/Beirut')::date+1)::timestamp AT TIME ZONE 'Asia/Beirut') END)<=${now.toISOString()}::timestamptz
        RETURNING member_id AS "memberId",plan_name_snapshot AS subject
      `
          .returnsRow({ memberId: "pg/uuid@1", subject: "pg/jsonb@1" })
          .build(),
      );
      if (!expired)
        return this.finish(tx, task.id, "SUPPRESSED", "PERIOD_CHANGED", now);
      await tx.execute(
        this.prisma.raw.sql`
        INSERT INTO notifications(id,member_id,type,dedupe_key,data)
        VALUES(${randomUUID()}::uuid,${expired.memberId}::uuid,'MEMBERSHIP_EXPIRED',${task.subscriptionId ?? ""},
          ${JSON.stringify({ subscriptionId: task.subscriptionId, subject: expired.subject })}::jsonb)
        ON CONFLICT(member_id,type,dedupe_key) DO NOTHING
      `
          .affectedCount()
          .build(),
      );
      return this.finish(tx, task.id, "COMPLETED", null, now);
    }
    if (businessDate(now).toString() !== task.localDate)
      return this.finish(tx, task.id, "SUPPRESSED", "OCCURRENCE_MISSED", now);
    const member = await this.member(tx, task.memberId);
    const kind =
      task.taskType === "BIRTHDAY" ? "birthday" : "membership-expiry";
    if (!member?.active) {
      return this.finish(tx, task.id, "SUPPRESSED", "MEMBER_INELIGIBLE", now);
    }
    let parameters: string[];
    let templateName: string;
    if (task.taskType === "BIRTHDAY") {
      if (
        !this.config.whatsapp.automationsEnabled ||
        !member.phone ||
        !hasWhatsAppConsent(member.consent, member.phone, kind)
      )
        return this.finish(tx, task.id, "SUPPRESSED", "MEMBER_INELIGIBLE", now);
      if (
        member.birthDate !== payload.birthDate ||
        !isBirthdayToday(member.birthDate, now)
      ) {
        return this.finish(tx, task.id, "SUPPRESSED", "BIRTHDAY_CHANGED", now);
      }
      const deliveredYear = await this.latestBirthdayDelivery(
        tx,
        task.memberId,
      );
      if (
        deliveredYear !== null &&
        deliveredYear >= Number(task.localDate.slice(0, 4))
      ) {
        await this.finish(
          tx,
          task.id,
          "SUPPRESSED",
          "BIRTHDAY_ALREADY_DELIVERED",
          now,
        );
        await this.refreshMember(task.memberId, tx, now);
        return "SUPPRESSED";
      }
      const unconfirmed = await this.unconfirmedBirthday(tx, task.memberId);
      if (
        unconfirmed &&
        unconfirmed.year >= Number(task.localDate.slice(0, 4))
      ) {
        return this.finish(
          tx,
          task.id,
          "SUPPRESSED",
          "BIRTHDAY_DELIVERY_UNCONFIRMED",
          now,
        );
      }
      templateName = this.config.whatsapp.birthdayTemplateName;
      parameters = [member.firstName];
    } else {
      if (!task.subscriptionId || typeof payload.expectedExpiry !== "string")
        return this.finish(tx, task.id, "SUPPRESSED", "INVALID_PERIOD", now);
      const candidate = await isMembershipReminderEligible(
        { raw: this.prisma.raw, runtime: () => tx },
        task.subscriptionId,
        payload.expectedExpiry,
        now,
      );
      if (!candidate || candidate.memberId !== member.memberId) {
        return this.finish(
          tx,
          task.id,
          "SUPPRESSED",
          "RENEWED_OR_CHANGED",
          now,
        );
      }
      await tx.execute(
        this.prisma.raw.sql`
        INSERT INTO notifications(id,member_id,type,dedupe_key,data)
        VALUES(${randomUUID()}::uuid,${member.memberId}::uuid,'MEMBERSHIP_EXPIRING',${task.subscriptionId},
          ${JSON.stringify({ subscriptionId: task.subscriptionId, subject: candidate.subject })}::jsonb)
        ON CONFLICT(member_id,type,dedupe_key) DO NOTHING
      `
          .affectedCount()
          .build(),
      );
      if (
        !candidate.paid ||
        !this.config.whatsapp.automationsEnabled ||
        !member.phone ||
        !hasWhatsAppConsent(member.consent, member.phone, kind) ||
        !this.config.whatsapp.membershipExpiryTemplateName
      )
        return this.finish(tx, task.id, "COMPLETED", null, now);
      templateName = this.config.whatsapp.membershipExpiryTemplateName;
      parameters = [candidate.firstName, candidate.expiryDate];
    }
    if (!templateName)
      return this.finish(
        tx,
        task.id,
        "SUPPRESSED",
        "TEMPLATE_UNCONFIGURED",
        now,
      );
    // Reading an existing outbox does not lock it: delivery callbacks lock outbox
    // before member/task, so an unnecessary upsert update would invert that order.
    const legacyKey =
      task.taskType === "BIRTHDAY"
        ? `birthday:${member.memberId}:${task.localDate.slice(0, 4)}`
        : `membership-expiry:${task.subscriptionId}:3-days`;
    let [outbox] = await tx.query(
      this.prisma.raw.sql`
      SELECT o.id FROM whatsapp_outbox o WHERE o.dedupe_key=${task.idempotencyKey}
        OR (o.dedupe_key=${legacyKey}
          AND (${task.taskType === "BIRTHDAY"} OR o.expected_expiry=NULLIF(${typeof payload.expectedExpiry === "string" ? payload.expectedExpiry : ""},'')::timestamptz)
          AND NOT EXISTS(SELECT 1 FROM automation_tasks t WHERE t.outbox_id=o.id))
      ORDER BY (o.dedupe_key=${task.idempotencyKey}) DESC LIMIT 1
    `
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
    if (!outbox) {
      await tx.execute(
        this.prisma.raw.sql`
      INSERT INTO whatsapp_outbox(id,dedupe_key,member_id,subscription_id,kind,recipient,template_name,parameters,expected_expiry)
      VALUES(${randomUUID()}::uuid,${task.idempotencyKey},${member.memberId}::uuid,NULLIF(${task.subscriptionId ?? ""},'')::uuid,
        ${kind},${member.phone},${templateName},${JSON.stringify(parameters)}::jsonb,
        NULLIF(${typeof payload.expectedExpiry === "string" ? payload.expectedExpiry : ""},'')::timestamptz)
      ON CONFLICT(dedupe_key) DO NOTHING
    `
          .affectedCount()
          .build(),
      );
      [outbox] = await tx.query(
        this.prisma.raw
          .sql`SELECT id FROM whatsapp_outbox WHERE dedupe_key=${task.idempotencyKey}`
          .returnsRow({ id: "pg/uuid@1" })
          .build(),
      );
    }
    if (!outbox) throw new Error("Outbox insertion did not return an identity");
    await tx.execute(
      this.prisma.raw.sql`
      UPDATE automation_tasks SET status='QUEUED',outbox_id=${outbox.id}::uuid,claim_token=NULL,locked_until=NULL,last_error=NULL
      WHERE id=${task.id}::uuid
    `
        .affectedCount()
        .build(),
    );
    await this.completeDelivery(outbox.id, tx, now);
    return "QUEUED";
  }

  /** Signed delivered/read confirmation replenishes the two-occurrence horizon. */
  async completeDelivery(
    outboxId: string,
    tx: TxContext,
    now = new Date(),
  ): Promise<void> {
    if (!this.enabled) return;
    this.scheduler?.afterCommit(tx);
    const [linked] = await tx.query(
      this.prisma.raw.sql`
      SELECT member_id AS "memberId",task_type AS "taskType" FROM automation_tasks WHERE outbox_id=${outboxId}::uuid AND status IN('QUEUED','CANCELLED','FAILED','SUPPRESSED')
    `
        .returnsRow({ memberId: "pg/uuid@1", taskType: "pg/text@1" })
        .build(),
    );
    if (!linked) {
      // Legacy birthdays can confirm before they have a linked automation task.
      // The signed delivery event is still enough to create their next occurrence.
      const [legacy] = await tx.query(
        this.prisma.raw.sql`
        SELECT member_id AS "memberId" FROM whatsapp_outbox WHERE id=${outboxId}::uuid
          AND kind='birthday' AND member_id IS NOT NULL AND delivery_status IN('delivered','read')
      `
          .returnsRow({ memberId: "pg/uuid@1" })
          .build(),
      );
      if (legacy) await this.refreshMember(legacy.memberId, tx, now);
      return;
    }
    // Only birthday recurrence needs member serialization. Membership processing
    // owns its subscription before its task and must not then acquire the member.
    if (linked.taskType === "BIRTHDAY")
      await this.lockMember(tx, linked.memberId);
    const [task] = await tx.query(
      this.prisma.raw.sql`
      SELECT t.id,t.idempotency_key AS "idempotencyKey",t.task_type AS "taskType",t.member_id AS "memberId",
        t.subscription_id AS "subscriptionId",t.local_date::text AS "localDate",t.payload,t.attempts,
        o.delivery_status AS "deliveryStatus",o.status AS "outboxStatus",t.status AS "taskStatus"
      FROM automation_tasks t JOIN whatsapp_outbox o ON o.id=t.outbox_id
      WHERE t.outbox_id=${outboxId}::uuid AND t.status IN('QUEUED','CANCELLED','FAILED','SUPPRESSED') FOR UPDATE OF t
    `
        .returnsRow({
          ...TASK_SHAPE,
          deliveryStatus: { codecId: "pg/text@1", nullable: true },
          outboxStatus: "pg/text@1",
          taskStatus: "pg/text@1",
        })
        .build(),
    );
    if (!task) return;
    if (!["delivered", "read"].includes(task.deliveryStatus ?? "")) {
      if (
        task.taskStatus === "QUEUED" &&
        ["FAILED", "SUPPRESSED", "BLOCKED"].includes(task.outboxStatus)
      ) {
        await this.finish(
          tx,
          task.id,
          task.outboxStatus === "FAILED" ? "FAILED" : "SUPPRESSED",
          "DELIVERY_NOT_COMPLETED",
          now,
        );
      }
      return;
    }
    if (task.taskStatus === "CANCELLED") {
      // Delivery may finish after a profile edit cancelled this occurrence.
      // Retain that cancellation, but reconcile the actual delivered year so
      // a replacement birthday does not produce a second greeting that year.
      if (task.taskType === "BIRTHDAY")
        await this.refreshMember(task.memberId, tx, now);
      return;
    }
    await this.finish(tx, task.id, "COMPLETED", null, now);
    if (task.taskType !== "BIRTHDAY") return;
    const member = await this.member(tx, task.memberId);
    if (
      !member?.active ||
      !member.birthDate ||
      member.birthDate !== object(task.payload).birthDate ||
      !hasWhatsAppConsent(member.consent, member.phone, "birthday")
    )
      return;
    const year = Number(task.localDate.slice(0, 4));
    for (const occurrence of birthdayHorizon(member.birthDate, now, year))
      await this.insert(tx, {
        key: this.birthdayKey(member.memberId, occurrence),
        type: "BIRTHDAY",
        memberId: member.memberId,
        occurrence,
        payload: { birthDate: member.birthDate },
      });
  }

  /** Root's outbox eligibility check can reject a task cancelled after it was queued. */
  async isDeliveryCurrent(
    outboxId: string,
    tx: Pick<TxContext, "query">,
  ): Promise<boolean> {
    if (!this.enabled) return true;
    const [row] = await tx.query(
      this.prisma.raw.sql`
      SELECT status FROM automation_tasks WHERE outbox_id=${outboxId}::uuid
    `
        .returnsRow({ status: "pg/text@1" })
        .build(),
    );
    return !row || row.status === "QUEUED" || row.status === "COMPLETED";
  }

  private async member(
    tx: TxContext,
    memberId: string,
  ): Promise<MemberSnapshot | null> {
    const [row] = await tx.query(
      this.prisma.raw.sql`
      SELECT m.id AS "memberId",m.birth_date::text AS "birthDate",u.first_name AS "firstName",
        u.phone_normalized AS phone,m.whatsapp_consent AS consent,
        (m.archived_at IS NULL AND u.status='ACTIVE' AND u.role='MEMBER') AS active
      FROM members m JOIN users u ON u.id=m.user_id WHERE m.id=${memberId}::uuid
    `
        .returnsRow({
          memberId: "pg/uuid@1",
          birthDate: { codecId: "pg/text@1", nullable: true },
          firstName: "pg/text@1",
          phone: { codecId: "pg/text@1", nullable: true },
          consent: "pg/jsonb@1",
          active: "pg/bool@1",
        })
        .build(),
    );
    return row
      ? { ...row, phone: row.phone ? normalizePhone(row.phone) : null }
      : null;
  }

  private async lockMember(tx: TxContext, memberId: string): Promise<void> {
    await tx.query(
      this.prisma.raw
        .sql`SELECT id FROM members WHERE id=${memberId}::uuid FOR NO KEY UPDATE`
        .returnsRow({ id: "pg/uuid@1" })
        .build(),
    );
  }

  private async latestBirthdayDelivery(
    tx: TxContext,
    memberId: string,
  ): Promise<number | null> {
    const [delivery] = await tx.query(
      this.prisma.raw.sql`
      SELECT max(year)::int AS year FROM (
        SELECT EXTRACT(YEAR FROM local_date)::int AS year FROM automation_tasks
          WHERE member_id=${memberId}::uuid AND task_type='BIRTHDAY' AND status='COMPLETED'
        UNION ALL SELECT EXTRACT(YEAR FROM (sent_at AT TIME ZONE 'Asia/Beirut'))::int
          FROM whatsapp_outbox WHERE member_id=${memberId}::uuid AND kind='birthday'
            AND delivery_status IN('delivered','read') AND sent_at IS NOT NULL
      ) delivered
    `
        .returnsRow({ year: { codecId: "pg/int4@1", nullable: true } })
        .build(),
    );
    return delivery?.year ?? null;
  }

  private async unconfirmedBirthday(
    tx: TxContext,
    memberId: string,
  ): Promise<{ year: number; birthDate: string | null } | null> {
    const [row] = await tx.query(
      this.prisma.raw.sql`
      SELECT COALESCE(EXTRACT(YEAR FROM t.local_date)::int,
        CASE WHEN o.dedupe_key ~ ':[0-9]{4}$' THEN right(o.dedupe_key,4)::int
          ELSE EXTRACT(YEAR FROM (COALESCE(o.sent_at,o.created_at) AT TIME ZONE 'Asia/Beirut'))::int END) AS year,
        t.payload->>'birthDate' AS "birthDate"
      FROM whatsapp_outbox o LEFT JOIN automation_tasks t ON t.outbox_id=o.id
      WHERE o.member_id=${memberId}::uuid AND o.kind='birthday' AND o.status IN('SENDING','SENT','UNKNOWN')
        AND COALESCE(o.delivery_status,'') NOT IN('delivered','read','failed')
      ORDER BY year DESC,o.created_at DESC,o.id LIMIT 1
    `
        .returnsRow({
          year: "pg/int4@1",
          birthDate: { codecId: "pg/text@1", nullable: true },
        })
        .build(),
    );
    return row ?? null;
  }

  private async insert(tx: TxContext, task: NewTask): Promise<void> {
    await tx.execute(
      this.prisma.raw.sql`
      INSERT INTO automation_tasks(id,idempotency_key,task_type,member_id,subscription_id,scheduled_at,next_attempt_at,local_date,time_zone,payload)
      VALUES(${randomUUID()}::uuid,${task.key},${task.type},${task.memberId}::uuid,NULLIF(${task.subscriptionId ?? ""},'')::uuid,
        ${task.occurrence.scheduledAt}::timestamptz,${task.occurrence.scheduledAt}::timestamptz,
        ${task.occurrence.localDate}::date,${task.occurrence.timeZone},${JSON.stringify(task.payload)}::jsonb)
      ON CONFLICT(idempotency_key) DO UPDATE SET status='PENDING',cancelled_at=NULL,last_error=NULL,
        scheduled_at=EXCLUDED.scheduled_at,next_attempt_at=EXCLUDED.next_attempt_at,payload=EXCLUDED.payload,
        claim_token=NULL,locked_until=NULL
      WHERE automation_tasks.outbox_id IS NULL AND (automation_tasks.status='CANCELLED'
        OR (automation_tasks.status IN('PENDING','PROCESSING') AND automation_tasks.payload IS DISTINCT FROM EXCLUDED.payload))
    `
        .affectedCount()
        .build(),
    );
  }

  private birthdayKey(
    memberId: string,
    occurrence: BusinessOccurrence,
  ): string {
    // The local month/day distinguishes a replaced future birthday; the final segment
    // remains the business year consumed by the existing outbox eligibility check.
    return `birthday:${memberId}:${occurrence.localDate.slice(5)}:${occurrence.localDate.slice(0, 4)}`;
  }

  private async cancelOther(
    tx: TxContext,
    memberId: string,
    type: TaskType,
    keepKeys: readonly string[],
    now: Date,
  ): Promise<void> {
    await tx.execute(
      this.prisma.raw.sql`
      UPDATE automation_tasks SET status='CANCELLED',cancelled_at=${now.toISOString()}::timestamptz,
          claim_token=NULL,locked_until=NULL,last_error='BUSINESS_CHANGED'
        WHERE member_id=${memberId}::uuid AND task_type=${type} AND status IN('PENDING','PROCESSING','QUEUED')
          AND idempotency_key NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(keepKeys)}::jsonb))
    `
        .affectedCount()
        .build(),
    );
  }

  private async cancelSubscriptionOther(
    tx: TxContext,
    subscriptionId: string,
    expiryKey: string | null,
    reminderKey: string | null,
    now: Date,
  ): Promise<void> {
    await tx.execute(
      this.prisma.raw.sql`
      UPDATE automation_tasks SET status='CANCELLED',cancelled_at=${now.toISOString()}::timestamptz,
          claim_token=NULL,locked_until=NULL,last_error='PERIOD_CHANGED'
        WHERE subscription_id=${subscriptionId}::uuid AND status IN('PENDING','PROCESSING','QUEUED')
          AND idempotency_key<>${expiryKey ?? ""} AND idempotency_key<>${reminderKey ?? ""}
    `
        .affectedCount()
        .build(),
    );
  }

  /** Paid, approved AFTER_CURRENT switches suppress the previous plan's pending reminder too. */
  private async cancelRenewedReminders(
    subscriptionId: string,
    tx: TxContext,
    now: Date,
  ): Promise<void> {
    await tx.execute(
      this.prisma.raw.sql`
      UPDATE automation_tasks t SET status='CANCELLED',cancelled_at=${now.toISOString()}::timestamptz,
        claim_token=NULL,locked_until=NULL,last_error='RENEWAL_CONFIRMED'
      FROM subscriptions current,subscriptions renewal
      WHERE renewal.id=${subscriptionId}::uuid AND renewal.status='ACTIVE' AND renewal.approved_at IS NOT NULL
        AND current.member_id=renewal.member_id AND current.id<>renewal.id
        AND t.subscription_id=current.id AND t.task_type='MEMBERSHIP_REMINDER' AND t.status IN('PENDING','PROCESSING','QUEUED')
        AND renewal.ends_at>renewal.starts_at
        AND renewal.ends_at>(CASE WHEN current.paid_period_starts_at IS NOT NULL THEN current.ends_at
          ELSE (((current.ends_at AT TIME ZONE 'Asia/Beirut')::date+1)::timestamp AT TIME ZONE 'Asia/Beirut') END)
        AND ((renewal.paid_period_starts_at IS NULL AND renewal.starts_at=current.ends_at)
          OR (renewal.paid_period_starts_at IS NULL AND renewal.plan_id=current.plan_id AND renewal.is_renewal
            AND GREATEST(renewal.starts_at,renewal.ends_at-make_interval(secs=>renewal.duration_days_at_purchase*86400))=current.ends_at)
          OR renewal.starts_at=(CASE WHEN current.paid_period_starts_at IS NOT NULL THEN current.ends_at
          ELSE (((current.ends_at AT TIME ZONE 'Asia/Beirut')::date+1)::timestamp AT TIME ZONE 'Asia/Beirut') END)
          OR (renewal.plan_id=current.plan_id AND renewal.is_renewal AND
            COALESCE(renewal.paid_period_starts_at,GREATEST(renewal.starts_at,renewal.ends_at-make_interval(secs=>renewal.duration_days_at_purchase*86400)))=
              (CASE WHEN current.paid_period_starts_at IS NOT NULL THEN current.ends_at
                ELSE (((current.ends_at AT TIME ZONE 'Asia/Beirut')::date+1)::timestamp AT TIME ZONE 'Asia/Beirut') END)))
    `
        .affectedCount()
        .build(),
    );
  }

  private async finish(
    tx: TxContext,
    taskId: string,
    status: string,
    error: string | null,
    now: Date,
  ): Promise<string> {
    await tx.execute(
      this.prisma.raw.sql`
      UPDATE automation_tasks SET status=${status},completed_at=CASE WHEN ${status}='COMPLETED'
        THEN ${now.toISOString()}::timestamptz ELSE completed_at END,claim_token=NULL,locked_until=NULL,last_error=NULLIF(${error ?? ""},'')
      WHERE id=${taskId}::uuid
    `
        .affectedCount()
        .build(),
    );
    return status;
  }
}
