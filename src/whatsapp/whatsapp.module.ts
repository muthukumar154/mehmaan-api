import { Module } from '@nestjs/common';
import { ConversationModule } from '../conversation/conversation.module';
import { HotelsModule } from '../hotels/hotels.module';
import { WhatsAppJobDispatcher } from './dispatcher';
import { WhatsAppInboundService } from './inbound.service';
import { WhatsAppOutboundService } from './outbound.service';
import { WhatsAppSendService } from './send.service';
import { WhatsAppStatusService } from './status.service';
import { CloudApiTransport, WHATSAPP_TRANSPORT } from './transport';
import { WhatsAppWebhookController } from './webhook.controller';

@Module({
  imports: [ConversationModule, HotelsModule],
  controllers: [WhatsAppWebhookController],
  providers: [
    { provide: WHATSAPP_TRANSPORT, useClass: CloudApiTransport },
    WhatsAppOutboundService,
    WhatsAppInboundService,
    WhatsAppSendService,
    WhatsAppStatusService,
    WhatsAppJobDispatcher,
  ],
  exports: [WhatsAppOutboundService],
})
export class WhatsAppModule {}
