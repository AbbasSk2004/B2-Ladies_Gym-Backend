import { Module } from "@nestjs/common";
import { WhatsAppWebhookController } from "./whatsapp.controller";
import { WHATSAPP_EVENT_ACCEPTOR } from "./whatsapp-events";
import { WhatsAppWebhookService } from "./whatsapp.service";
import { IdentityModule } from "../identity/identity.module";
import { AutomationModule } from "../automation/automation.module";
import { WhatsAppInboxService } from "./whatsapp-inbox.service";
import { WhatsAppConnectionService } from "./whatsapp-connection.service";
import { WhatsAppGraphClient } from "./whatsapp-graph";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";
import { WhatsAppAdminController } from "./whatsapp-admin.controller";
import { WhatsAppConversationsService } from "./whatsapp-conversations.service";
import { AutomationSchedulerService } from "../automation/automation-scheduler.service";
import {
  AutomationSchedulerController,
  SchedulerAuthGuard,
} from "../automation/automation-scheduler.controller";

@Module({
  imports: [IdentityModule, AutomationModule],
  controllers: [
    WhatsAppWebhookController,
    WhatsAppAdminController,
    AutomationSchedulerController,
  ],
  providers: [
    WhatsAppWebhookService,
    WhatsAppInboxService,
    WhatsAppConnectionService,
    WhatsAppGraphClient,
    WhatsAppMessagingService,
    WhatsAppConversationsService,
    AutomationSchedulerService,
    SchedulerAuthGuard,
    {
      provide: WHATSAPP_EVENT_ACCEPTOR,
      useExisting: WhatsAppInboxService,
    },
  ],
  exports: [WhatsAppMessagingService],
})
export class WhatsAppModule {}
