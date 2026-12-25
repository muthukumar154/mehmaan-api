import { Global, Module } from '@nestjs/common';
import { LangfuseLinksService } from './langfuse-links.service';
import { LangfuseService } from './langfuse.service';

@Global()
@Module({
  providers: [LangfuseService, LangfuseLinksService],
  exports: [LangfuseService, LangfuseLinksService],
})
export class ObservabilityModule {}
