import { Inject, Injectable } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { PrismaService } from "../../core/prisma/prisma.service";
import { WhatsAppInboxService } from "../whatsapp/whatsapp-inbox.service";
import { WhatsAppMessagingService } from "../whatsapp/whatsapp-messaging.service";
import { AutomationService } from "./automation.service";
import { SchedulerSyncService } from "./scheduler-sync.service";

export interface SchedulerSnapshot {
  enabled: boolean;
  nextWakeAt: string | null;
  work: { tasks: boolean; inbox: boolean; outbox: boolean };
}

@Injectable()
export class AutomationSchedulerService {
  lastDispatchAt: string | null = null;
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly automation: AutomationService,
    private readonly inbox: WhatsAppInboxService,
    private readonly messaging: WhatsAppMessagingService,
    private readonly sync: SchedulerSyncService,
  ) {}

  /** One read, no claims or writes. Each branch looks only at executable work or live leases. */
  async schedule(): Promise<SchedulerSnapshot> {
    const enabled =
      this.config.scheduler.enabled && this.config.automation.enabled;
    const result: SchedulerSnapshot = {
      enabled,
      nextWakeAt: null,
      work: { tasks: false, inbox: false, outbox: false },
    };
    if (!enabled) return result;
    const candidates = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      SELECT source, wake_at::text AS "wakeAt" FROM (
        (SELECT 'tasks' AS source, GREATEST(scheduled_at,next_attempt_at) AS wake_at
          FROM automation_tasks WHERE status='PENDING' ORDER BY GREATEST(scheduled_at,next_attempt_at),id LIMIT 1)
        UNION ALL (SELECT 'tasks', locked_until + interval '1 millisecond' FROM automation_tasks
          WHERE status='PROCESSING' ORDER BY locked_until,id LIMIT 1)
        UNION ALL (SELECT 'inbox',next_attempt_at FROM whatsapp_inbox WHERE status='PENDING'
          ORDER BY next_attempt_at,id LIMIT 1)
        UNION ALL (SELECT 'inbox',locked_until + interval '1 millisecond' FROM whatsapp_inbox WHERE status='PROCESSING'
          ORDER BY locked_until,id LIMIT 1)
        UNION ALL (SELECT 'outbox',next_attempt_at FROM whatsapp_outbox
          WHERE status IN ('PENDING','RETRY') AND attempts<5
            AND (kind='verification' OR ${this.config.whatsapp.automationsEnabled})
          ORDER BY next_attempt_at,id LIMIT 1)
        UNION ALL (SELECT 'outbox',locked_until + interval '1 millisecond' FROM whatsapp_outbox WHERE status='SENDING'
          ORDER BY locked_until,id LIMIT 1)
      ) candidates WHERE wake_at IS NOT NULL
    `
        .returnsRow({ source: "pg/text@1", wakeAt: "pg/text@1" })
        .build(),
    );
    const now = Date.now();
    for (const candidate of candidates) {
      const at = new Date(candidate.wakeAt).toISOString();
      if (!result.nextWakeAt || at < result.nextWakeAt) result.nextWakeAt = at;
      if (Date.parse(at) <= now && candidate.source in result.work)
        result.work[candidate.source as keyof SchedulerSnapshot["work"]] = true;
    }
    return result;
  }

  async dispatch() {
    return this.sync.withoutNotifications(async () => {
      const before = await this.schedule();
      const tasks = { claimed: 0, queued: 0, completed: 0 };
      if (!before.enabled)
        return { ...before, tasks, outboxProcessed: 0, retryNotBefore: null };
      const deadlineAt = Date.now() + 25_000;
      if (before.work.inbox)
        await this.inbox.processPending({
          maxEvents: 10,
          deadlineAt: Math.min(deadlineAt, Date.now() + 8_000),
        });
      if (before.work.tasks && Date.now() < deadlineAt)
        Object.assign(
          tasks,
          await this.automation.dispatchDue(20, new Date(), {
            deadlineAt: Math.min(deadlineAt, Date.now() + 8_000),
          }),
        );
      let outboxProcessed = 0;
      if ((before.work.outbox || tasks.queued > 0) && Date.now() < deadlineAt)
        outboxProcessed = await this.messaging.processPending(new Date(), {
          limit: 1,
          deadlineAt,
        });
      const next = await this.schedule();
      let retryNotBefore: string | null = null;
      // A disconnected account or unavailable templates leave durable pending work.
      // Back off instead of repeatedly waking Compute for the same blocked row.
      if (
        next.nextWakeAt &&
        Date.parse(next.nextWakeAt) <= Date.now() &&
        !tasks.claimed &&
        !outboxProcessed &&
        before.nextWakeAt === next.nextWakeAt
      ) {
        retryNotBefore = new Date(Date.now() + 60_000).toISOString();
        next.nextWakeAt = retryNotBefore;
      }
      this.lastDispatchAt = new Date().toISOString();
      return { ...next, tasks, outboxProcessed, retryNotBefore };
    });
  }

  /** Operator-only inspection; these aggregates never run during routine reconciliation. */
  async status() {
    const schedule = await this.schedule();
    const operational = {
      lastDispatchAt: this.lastDispatchAt,
      lastSyncSuccessAt: this.sync.lastSuccessAt,
      lastSyncFailureAt: this.sync.lastFailureAt,
    };
    if (!schedule.enabled) return { ...schedule, ...operational, counts: null };
    const [counts] = await this.prisma.runtime().query(
      this.prisma.raw.sql`
      SELECT count(*) FILTER(WHERE status='PENDING' AND scheduled_at<=now() AND next_attempt_at<=now())::int AS due,
        min(scheduled_at) FILTER(WHERE status='PENDING' AND scheduled_at<=now() AND next_attempt_at<=now())::text AS "oldestOverdueAt",
        count(*) FILTER(WHERE status='PROCESSING' AND locked_until>=now())::int AS "activeLeases",
        count(*) FILTER(WHERE status='PROCESSING' AND locked_until<now())::int AS "expiredLeases",
        count(*) FILTER(WHERE status='PENDING' AND attempts>0)::int AS retrying,
        count(*) FILTER(WHERE status='FAILED')::int AS failed,
        (SELECT count(*)::int FROM whatsapp_outbox WHERE status IN ('FAILED','BLOCKED','UNKNOWN')) AS "outboxFailures"
      FROM automation_tasks WHERE status IN ('PENDING','PROCESSING','FAILED')
    `
        .returnsRow({
          due: "pg/int4@1",
          oldestOverdueAt: { codecId: "pg/text@1", nullable: true },
          activeLeases: "pg/int4@1",
          expiredLeases: "pg/int4@1",
          retrying: "pg/int4@1",
          failed: "pg/int4@1",
          outboxFailures: "pg/int4@1",
        })
        .build(),
    );
    return { ...schedule, ...operational, counts };
  }
}
