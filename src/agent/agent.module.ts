import { Module } from '@nestjs/common';
import { ConversationModule } from '../conversation/conversation.module';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatController } from './chat.controller';
import { ReplyService } from './reply.service';

@Module({
  imports: [ConversationModule],
  controllers: [ChatController],
  providers: [ReplyService, ChatRateLimitGuard],
  exports: [ReplyService],
})
export class AgentModule {}
