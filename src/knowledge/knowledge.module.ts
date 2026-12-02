import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { IngestionService } from './ingestion.service';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeRepository } from './knowledge.repository';
import { RetrievalService } from './retrieval.service';

@Module({
  imports: [LlmModule],
  controllers: [KnowledgeController],
  providers: [KnowledgeRepository, IngestionService, RetrievalService],
  exports: [KnowledgeRepository, IngestionService, RetrievalService],
})
export class KnowledgeModule {}
