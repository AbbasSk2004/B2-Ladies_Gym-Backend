import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { JOB_LOCKS } from "../../core/jobs/job-locks";
import { PrismaService } from "../../core/prisma/prisma.service";
import { GYM_TIME_ZONE } from "../../core/util/dates";
import { MembershipsService } from "./memberships.service";

/**
 * Time-driven membership transitions.
 *
 * This replaces the frontend's `normalise()` — which expired memberships as a
 * side effect of whoever happened to load a page first. That approach had three
 * problems worth naming, because they are the reason this file exists:
 *
 *   1. A GET that writes cannot be cached and cannot be retried safely.
 *   2. Two concurrent reads both run the sweep, racing the "emit once" check.
 *   3. If nobody opens the app, nothing happens at all — a membership expiring
 *      at 2am stayed ACTIVE until someone looked, so a member could be admitted
 *      on an expired membership.
 */
@Injectable()
export class MembershipJobs {
  private readonly logger = new Logger(MembershipJobs.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly memberships: MembershipsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Lapses memberships whose period has ended. Correctness, not housekeeping. */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: "membership-expiry" })
  async expireMemberships(): Promise<void> {
    if (!this.config.jobs.enabled || this.config.automation.enabled) return;

    const expired = await this.prisma.withAdvisoryLock(
      JOB_LOCKS.MEMBERSHIP_EXPIRY,
      () => this.memberships.expireDue(),
    );

    if (expired && expired > 0) {
      this.logger.log(`membership-expiry: ${expired} lapsed`);
    }
  }

  /** Warns members whose membership is about to end. Runs once each morning. */
  @Cron("0 9 * * *", { name: "membership-reminders", timeZone: GYM_TIME_ZONE })
  async remindExpiring(): Promise<void> {
    if (!this.config.jobs.enabled || this.config.automation.enabled) return;

    const warned = await this.prisma.withAdvisoryLock(
      JOB_LOCKS.MEMBERSHIP_REMINDERS,
      async () => {
        const count = await this.memberships.remindExpiring();
        await this.memberships.queueWhatsAppAutomations();
        return count;
      },
    );

    if (warned && warned > 0) {
      this.logger.log(`membership-reminders: ${warned} warned`);
    }
  }
}
