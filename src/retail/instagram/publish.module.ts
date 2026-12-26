import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { ContentModule } from '../../content/content.module';
import { SecretsModule } from '../../hotels/secrets.module';
import { JobDispatcherRegistry } from '../../jobs/dispatcher.registry';
import { LlmModule } from '../../llm/llm.module';
import { MailModule } from '../../mail/mail.module';
import { parseJob } from '../../whatsapp/dispatcher';
import { CloudApiTransport, WHATSAPP_TRANSPORT } from '../../whatsapp/transport';
import { ProductsModule } from '../products/products.module';
import { CloudInstagramPublisher, INSTAGRAM_PUBLISHER } from './instagram-publish.client';
import { InstagramPublishController } from './publish.controller';
import {
  INSTAGRAM_PUBLISH_JOB,
  INSTAGRAM_RENDER_JOB,
  InstagramPublishService,
} from './publish.service';
import { FfmpegReelRenderer, REEL_RENDERER } from './reel-renderer';

const publishJobSchema = z.object({ publishId: z.string().min(1) });

@Injectable()
export class InstagramPublishJobs implements OnModuleInit {
  private readonly logger = new Logger(InstagramPublishJobs.name);

  constructor(
    private readonly registry: JobDispatcherRegistry,
    private readonly publish: InstagramPublishService,
  ) {}

  onModuleInit(): void {
    this.registry.register(INSTAGRAM_PUBLISH_JOB, async (payload) => {
      const { publishId } = parseJob(publishJobSchema, payload, INSTAGRAM_PUBLISH_JOB);
      const outcome = await this.publish.run(publishId);
      this.logger.log(`Instagram post ${publishId}: ${outcome}`);
    });
    this.registry.register(INSTAGRAM_RENDER_JOB, async (payload) => {
      const { publishId } = parseJob(publishJobSchema, payload, INSTAGRAM_RENDER_JOB);
      const outcome = await this.publish.render(publishId);
      this.logger.log(`Reel video for ${publishId}: ${outcome}`);
    });
  }
}

/**
 * Shops post photos to their Instagram, now or at a set time: a product's
 * (comments then get its replies) or any photo from the owner's computer.
 * With a song from Instagram's music, the photo goes out as a Reel: a silent
 * video with a slow zoom (FfmpegReelRenderer) and the song added by Instagram.
 *
 * The `instagram_publishes` model is new: after `pnpm db:generate`, restart
 * `start:dev`, which copies the generated client into dist only at start.
 */
@Module({
  imports: [ContentModule, LlmModule, MailModule, ProductsModule, SecretsModule],
  controllers: [InstagramPublishController],
  providers: [
    InstagramPublishService,
    InstagramPublishJobs,
    { provide: INSTAGRAM_PUBLISHER, useClass: CloudInstagramPublisher },
    { provide: REEL_RENDERER, useClass: FfmpegReelRenderer },
    // Only for the owner's failed-post template message.
    { provide: WHATSAPP_TRANSPORT, useClass: CloudApiTransport },
  ],
})
export class InstagramPublishModule {}
