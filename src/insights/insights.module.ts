import { Module } from '@nestjs/common';
import { ChatRateLimitGuard } from '../agent/chat-rate-limit.guard';
import { ContentModule } from '../content/content.module';
import { HotelsModule } from '../hotels/hotels.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { AdminController } from './admin.controller';
import { InsightsController } from './insights.controller';
import { PublicController } from './public.controller';

/** Dashboard data, the public widget/marketing routes and the platform console. */
@Module({
  imports: [KnowledgeModule, HotelsModule, ContentModule],
  controllers: [InsightsController, PublicController, AdminController],
  providers: [ChatRateLimitGuard],
})
export class InsightsModule {}
