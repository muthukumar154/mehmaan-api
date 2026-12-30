import { Module } from '@nestjs/common';
import { OrderRequestsModule } from '../retail/orders/order-requests.module';
import { OrchestratorService } from '../agent/orchestrator/orchestrator.service';
import { BookingModule } from '../booking/booking.module';
import { ContentModule } from '../content/content.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { LlmModule } from '../llm/llm.module';
import { ReplyJudgeService } from '../agent/reply-judge.service';
import { ProductsModule } from '../retail/products/products.module';
import { RetailTurnService } from '../retail/retail-turn.service';
import { MailModule } from '../mail/mail.module';
import { RealtyModule } from '../realty/realty.module';
import { RealtyTurnService } from '../realty/chat/realty-turn.service';
import { StaffCorrectionService } from './staff-correction.service';
import { ConversationTurnService } from './turn.service';

/**
 * Channel-agnostic conversation logic. Web chat, WhatsApp and any future
 * channel import this module rather than reaching for the agent directly.
 * The orchestrator lives here too, so every channel gets the same routing.
 */
@Module({
  imports: [
    LlmModule,
    KnowledgeModule,
    BookingModule,
    ContentModule,
    ProductsModule,
    OrderRequestsModule,
    RealtyModule,
    MailModule,
  ],
  providers: [
    ConversationTurnService,
    RetailTurnService,
    RealtyTurnService,
    OrchestratorService,
    ReplyJudgeService,
    StaffCorrectionService,
  ],
  exports: [ConversationTurnService, StaffCorrectionService],
})
export class ConversationModule {}
