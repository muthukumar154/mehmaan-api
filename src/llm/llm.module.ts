import { Module } from '@nestjs/common';
import { EmbeddingsService } from './embeddings.service';
import { ImageEmbeddingsService } from './image-embeddings.service';
import { ModelService } from './model.service';

/** Model access shared by knowledge ingestion/retrieval and the reply agent. */
@Module({
  providers: [EmbeddingsService, ImageEmbeddingsService, ModelService],
  exports: [EmbeddingsService, ImageEmbeddingsService, ModelService],
})
export class LlmModule {}
