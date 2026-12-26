import { Module } from '@nestjs/common';
import { HotelsModule } from '../hotels/hotels.module';
import { ChannelsModule } from '../channels/channels.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { MailModule } from '../mail/mail.module';
import { OrderRequestsModule } from '../retail/orders/order-requests.module';
import { ProductsModule } from '../retail/products/products.module';
import { CallSignalingClient } from './call-signaling.client';
import { VoiceController } from './voice.controller';
import { VoiceService } from './voice.service';

@Module({
  imports: [
    HotelsModule,
    ProductsModule,
    KnowledgeModule,
    OrderRequestsModule,
    ChannelsModule,
    MailModule,
  ],
  controllers: [VoiceController],
  providers: [CallSignalingClient, VoiceService],
  exports: [VoiceService],
})
export class VoiceModule {}
