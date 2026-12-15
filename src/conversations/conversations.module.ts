import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { ConversationModule } from '../conversation/conversation.module';
import { ConversationsController } from './conversations.controller';

/** Staff-facing inbox for channel conversations. */
@Module({
  imports: [ChannelsModule, ConversationModule],
  controllers: [ConversationsController],
})
export class ConversationsModule {}
