import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { JOB_LOCKS } from '../../core/jobs/job-locks';
import { PrismaService } from '../../core/prisma/prisma.service';
import { PaymentReconciliationService } from './payment-reconciliation.service';

/**
 * Time-driven payment repair.
 *
 * The provider's callbacks are the fast path; this is the one that is guaranteed
 * to run. A webhook can be lost, delivered before the attempt row was committed,
 * or arrive while the process is down, and nothing in the request path can
 * discover that. Reconciliation is what makes "eventually correct" true rather
 * than hopeful.
 */
@Injectable()
export class PaymentJobs {
  private readonly logger = new Logger(PaymentJobs.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reconciliation: PaymentReconciliationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES, { name: 'payment-reconciliation' })
  async reconcilePayments(): Promise<void> {
    if (!this.config.jobs.enabled) return;

    const report = await this.prisma.withAdvisoryLock(JOB_LOCKS.PAYMENT_RECONCILIATION, () =>
      this.reconciliation.reconcile(),
    );

    // Null means another instance holds the lock, which is not a problem.
    if (!report) return;

    if (report.settledFromProvider > 0 || report.repairedEntitlements > 0) {
      this.logger.warn(
        `payment-reconciliation: ${report.settledFromProvider} settled from provider, ` +
          `${report.repairedEntitlements} entitlement(s) repaired, ` +
          `${report.abandonedAttempts} attempt(s) abandoned`,
      );
    }
  }
}
