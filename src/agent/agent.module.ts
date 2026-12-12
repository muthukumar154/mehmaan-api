import { Module } from '@nestjs/common';
import { BookingModule } from '../booking/booking.module';
import { ConversationModule } from '../conversation/conversation.module';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatController } from './chat.controller';
import { ReplyService } from './reply.service';

@Module({
  imports: [ConversationModule, BookingModule],
  controllers: [ChatController],
  providers: [ReplyService, ChatRateLimitGuard],
  exports: [ReplyService],
})
export class AgentModule {}
