import { Module } from '@nestjs/common';
import { ConversationModule } from '../conversation/conversation.module';
import { ChannelAdapterRegistry } from './adapter.registry';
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
  imports: [ConversationModule],
  providers: [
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
