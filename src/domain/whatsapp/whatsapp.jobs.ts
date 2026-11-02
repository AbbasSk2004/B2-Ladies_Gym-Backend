import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { JOB_LOCKS } from "../../core/jobs/job-locks";
import { PrismaService } from "../../core/prisma/prisma.service";
import { WhatsAppInboxService } from "./whatsapp-inbox.service";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";

@Injectable()
export class WhatsAppJobs {
  private readonly logger = new Logger(WhatsAppJobs.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly inbox: WhatsAppInboxService,
    private readonly messages: WhatsAppMessagingService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Cron("0 * * * * *", { timeZone: "Asia/Beirut" })
  async processInbox(): Promise<void> {
    if (!this.config.jobs.enabled) return;
    try {
      await this.prisma.withAdvisoryLock(JOB_LOCKS.WHATSAPP_INBOX, () =>
        this.inbox.processPending(),
      );
    } catch {
      this.logger.error(
        "WhatsApp inbox worker failed; durable events remain available for retry",
      );
    }
  }

  @Cron("30 * * * * *", { timeZone: "Asia/Beirut" })
  async processOutbox(): Promise<void> {
    if (!this.config.jobs.enabled) return;
    try {
      await this.prisma.withAdvisoryLock(JOB_LOCKS.WHATSAPP_OUTBOX, () =>
        this.messages.processPending(),
      );
    } catch {
      this.logger.error(
        "WhatsApp outbox worker failed; inspect pending delivery state",
      );
    }
  }

  @Cron("0 15 3 * * *", { timeZone: "Asia/Beirut" })
  async cleanup(): Promise<void> {
    if (!this.config.jobs.enabled) return;
    try {
      await this.inbox.cleanupPendingSignups();
    } catch {
      this.logger.error("WhatsApp expired signup cleanup failed");
    }
  }
}
