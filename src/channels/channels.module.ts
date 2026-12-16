import { Module } from '@nestjs/common';
import { BookingModule } from '../booking/booking.module';
import { ContentModule } from '../content/content.module';
import { ConversationModule } from '../conversation/conversation.module';
import { ChatRateLimitGuard } from '../agent/chat-rate-limit.guard';
import { ChannelAdapterRegistry } from './adapter.registry';
import { BookingFormController } from './booking-form.controller';
import { ChannelInboundService } from './inbound.service';
import { ChannelOutboundService } from './outbound.service';
import { ChannelSendService } from './send.service';

/**
 * Channel-neutral messaging pipeline: inbound turn → outbox → send.
 *
 * Channel modules (WhatsApp, Instagram) import this module, register their
 * adapter with `ChannelAdapterRegistry`, and route their jobs here.
 */
@Module({
  imports: [ConversationModule, ContentModule, BookingModule],
  controllers: [BookingFormController],
  providers: [
    ChatRateLimitGuard,
    ChannelAdapterRegistry,
    ChannelInboundService,
    ChannelOutboundService,
    ChannelSendService,
  ],
  exports: [
    ChannelAdapterRegistry,
    ChannelInboundService,
    ChannelOutboundService,
    ChannelSendService,
  ],
})
export class ChannelsModule {}
