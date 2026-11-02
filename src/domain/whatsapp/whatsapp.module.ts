import { Module } from '@nestjs/common';
import { WhatsAppWebhookController } from './whatsapp.controller';
import {
  WHATSAPP_EVENT_ACCEPTOR,
  UnavailableWhatsAppEventAcceptor,
} from './whatsapp-events';
import { WhatsAppWebhookService } from './whatsapp.service';

@Module({
  controllers: [WhatsAppWebhookController],
  providers: [
    WhatsAppWebhookService,
    {
      provide: WHATSAPP_EVENT_ACCEPTOR,
      useClass: UnavailableWhatsAppEventAcceptor,
    },
  ],
})
export class WhatsAppModule {}
