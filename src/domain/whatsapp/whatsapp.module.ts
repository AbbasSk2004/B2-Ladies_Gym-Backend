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
import { WhatsAppJobs } from "./whatsapp.jobs";
import { WhatsAppConversationsService } from "./whatsapp-conversations.service";

@Module({
  imports: [IdentityModule, AutomationModule],
  controllers: [WhatsAppWebhookController, WhatsAppAdminController],
  providers: [
    WhatsAppWebhookService,
    WhatsAppInboxService,
    WhatsAppConnectionService,
    WhatsAppGraphClient,
    WhatsAppMessagingService,
    WhatsAppJobs,
    WhatsAppConversationsService,
    {
      provide: WHATSAPP_EVENT_ACCEPTOR,
      useExisting: WhatsAppInboxService,
    },
  ],
  exports: [WhatsAppMessagingService],
})
export class WhatsAppModule {}
