import { VoiceModule } from '../voice/voice.module';
import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { HotelsModule } from '../hotels/hotels.module';
import { WhatsAppChannelAdapter } from './adapter';
import { WhatsAppJobDispatcher } from './dispatcher';
import { WhatsAppStatusService } from './status.service';
import { CloudApiTransport, WHATSAPP_TRANSPORT } from './transport';
import { WhatsAppWebhookController } from './webhook.controller';

@Module({
  imports: [ChannelsModule, HotelsModule, VoiceModule],
  controllers: [WhatsAppWebhookController],
  providers: [
    { provide: WHATSAPP_TRANSPORT, useClass: CloudApiTransport },
    WhatsAppChannelAdapter,
    WhatsAppStatusService,
    WhatsAppJobDispatcher,
  ],
})
export class WhatsAppModule {}
