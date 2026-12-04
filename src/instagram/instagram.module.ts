import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { HotelsModule } from '../hotels/hotels.module';
import { InstagramChannelAdapter } from './adapter';
import { InstagramJobDispatcher } from './dispatcher';
import { InstagramTokenExpiryService } from './token-expiry.service';
import { CloudInstagramTransport, INSTAGRAM_TRANSPORT } from './transport';
import { InstagramWebhookController } from './webhook.controller';

@Module({
  imports: [ChannelsModule, HotelsModule],
  controllers: [InstagramWebhookController],
  providers: [
    { provide: INSTAGRAM_TRANSPORT, useClass: CloudInstagramTransport },
    InstagramChannelAdapter,
    InstagramJobDispatcher,
    InstagramTokenExpiryService,
  ],
})
export class InstagramModule {}
