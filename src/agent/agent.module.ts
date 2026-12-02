import { Module } from '@nestjs/common';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { LlmModule } from '../llm/llm.module';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatController } from './chat.controller';
import { ReplyService } from './reply.service';

@Module({
  imports: [LlmModule, KnowledgeModule],
  controllers: [ChatController],
  providers: [ReplyService, ChatRateLimitGuard],
  exports: [ReplyService],
})
export class AgentModule {}
