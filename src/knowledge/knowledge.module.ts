import { Module } from '@nestjs/common';
import { FILE_STORAGE } from '../content/storage/file-storage';
import { LocalDiskStorage } from '../content/storage/local-disk.storage';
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
    // cannot be imported back). Both resolve to the same UPLOAD_DIR.
    { provide: FILE_STORAGE, useClass: LocalDiskStorage },
  ],
  exports: [KnowledgeRepository, IngestionService, RetrievalService, AnswerCacheService],
})
export class KnowledgeModule {}
