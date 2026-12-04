import { Module } from '@nestjs/common';
import { BookingModule } from '../booking/booking.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { LlmModule } from '../llm/llm.module';
import { ConversationTurnService } from './turn.service';

/**
 * Channel-agnostic conversation logic. Web chat, WhatsApp and any future
 * channel import this module rather than reaching for the agent directly.
 */
@Module({
  imports: [LlmModule, KnowledgeModule, BookingModule],
  providers: [ConversationTurnService],
  exports: [ConversationTurnService],
})
export class ConversationModule {}
