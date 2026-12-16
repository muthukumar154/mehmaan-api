import { Module } from '@nestjs/common';
import { fileStorageProvider } from '../content/storage/storage.provider';
import { LlmModule } from '../llm/llm.module';
import { AnswerCacheService } from './answer-cache.service';
import { IngestionService } from './ingestion.service';
import { KnowledgeIngestionWorker } from './ingestion.worker';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeRepository } from './knowledge.repository';
import { RetrievalService } from './retrieval.service';

@Module({
  imports: [LlmModule],
  controllers: [KnowledgeController],
  providers: [
    KnowledgeRepository,
    IngestionService,
    KnowledgeIngestionWorker,
    RetrievalService,
    AnswerCacheService,
    // Same storage binding as ContentModule (which imports this module, so it
    // cannot be imported back). Both use the same STORAGE_DRIVER choice.
    fileStorageProvider,
  ],
  exports: [KnowledgeRepository, IngestionService, RetrievalService, AnswerCacheService],
})
export class KnowledgeModule {}
