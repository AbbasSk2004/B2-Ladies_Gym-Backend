import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';
import { JOB_LOCKS } from '../../core/jobs/job-locks';
import { PrismaService } from '../../core/prisma/prisma.service';
import { ClassesService } from './classes.service';

/**
 * Time-driven class transitions.
 *
 * The only decision this makes is a factual one: a session whose end time has
 * passed is over. It never decides that a class should be confirmed, cancelled
 * or split (§38) — those are people's decisions.
 *
 * **It records no attendance.** An earlier revision of this comment claimed the
 * closing sweep marked every confirmed place `ATTENDED`, which is exactly the
 * synthesis the correction removed: a session ending says the session ended, not
 * that anyone turned up. `ATTENDED` is written in one place only — reception
 * admitting a member at the door — and `NO_SHOW` by no code path at all, because
 * absence is not something a clock can distinguish from an unrecorded arrival.
 */
@Injectable()
export class ClassJobs {
  private readonly logger = new Logger(ClassJobs.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly classes: ClassesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'class-completion' })
  async completeFinishedClasses(): Promise<void> {
    if (!this.config.jobs.enabled) return;

    const completed = await this.prisma.withAdvisoryLock(JOB_LOCKS.CLASS_COMPLETION, () =>
      this.classes.completeDue(),
    );

    // Null means another instance holds the lock, which is not a problem.
    if (completed && completed > 0) {
      this.logger.log(`class-completion: ${completed} session(s) closed`);
    }
  }
}
