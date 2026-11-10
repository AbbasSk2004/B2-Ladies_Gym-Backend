import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { WhatsAppInboxService } from "./whatsapp-inbox.service";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";

@Injectable()
export class WhatsAppJobs {
  private readonly logger = new Logger(WhatsAppJobs.name);
  constructor(
    private readonly inbox: WhatsAppInboxService,
    private readonly messages: WhatsAppMessagingService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Recovery for failed/interrupted acceptance and bulk sync; fresh events trigger directly. */
  @Cron("0 */15 * * * *", { timeZone: "Asia/Beirut" })
  async processInbox(): Promise<void> {
    if (!this.config.jobs.enabled) return;
    try {
      await this.inbox.processPending();
    } catch {
      this.logger.error(
        "WhatsApp inbox worker failed; durable events remain available for retry",
      );
    }
  }

  /** Row claims and ambiguous-send handling make recovery safe across instances. */
  @Cron("30 */15 * * * *", { timeZone: "Asia/Beirut" })
  async processOutbox(): Promise<void> {
    if (!this.config.jobs.enabled) return;
    try {
      await this.messages.processPending();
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
