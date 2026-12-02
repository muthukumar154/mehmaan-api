import { Module } from '@nestjs/common';
import { EmbeddingsService } from './embeddings.service';

/** Model access shared by knowledge ingestion/retrieval and the reply agent. */
@Module({
  providers: [EmbeddingsService],
  exports: [EmbeddingsService],
})
export class LlmModule {}
