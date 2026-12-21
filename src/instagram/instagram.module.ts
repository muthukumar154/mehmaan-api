import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { HotelsModule } from '../hotels/hotels.module';
import { CommentReplyService } from '../retail/instagram/comment-reply.service';
import { ProductsModule } from '../retail/products/products.module';
import { InstagramChannelAdapter } from './adapter';
import { InstagramJobDispatcher } from './dispatcher';
import { InstagramTokenExpiryService } from './token-expiry.service';
import { CloudInstagramTransport, INSTAGRAM_TRANSPORT } from './transport';
import { InstagramWebhookController } from './webhook.controller';

@Module({
  imports: [ChannelsModule, HotelsModule, ProductsModule],
  controllers: [InstagramWebhookController],
  providers: [
    { provide: INSTAGRAM_TRANSPORT, useClass: CloudInstagramTransport },
    InstagramChannelAdapter,
    InstagramJobDispatcher,
    InstagramTokenExpiryService,
    CommentReplyService,
  ],
})
export class InstagramModule {}
