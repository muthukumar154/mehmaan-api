import { Module } from '@nestjs/common';
import { EmbeddingsService } from './embeddings.service';
import { ModelService } from './model.service';

/** Model access shared by knowledge ingestion/retrieval and the reply agent. */
@Module({
  providers: [EmbeddingsService, ModelService],
  exports: [EmbeddingsService, ModelService],
})
export class LlmModule {}
