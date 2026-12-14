import { Module } from '@nestjs/common';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { ContentController } from './content.controller';
import { ContentService } from './content.service';
import { ContentFileCleanupService } from './file-cleanup.service';
import { MediaController } from './media.controller';
import { WelcomeMediaController } from './welcome-media.controller';
import { FILE_STORAGE } from './storage/file-storage';
import { LocalDiskStorage } from './storage/local-disk.storage';

/**
 * Structured content: the catalogue, its files and the public media route.
 * Storage is bound by token; swap LocalDiskStorage for S3/GCS in one place.
 */
@Module({
  imports: [KnowledgeModule],
  controllers: [ContentController, MediaController, WelcomeMediaController],
  providers: [
    ContentService,
    ContentFileCleanupService,
    { provide: FILE_STORAGE, useClass: LocalDiskStorage },
  ],
  // The storage binding is shared so other modules' uploads land in the same place.
  exports: [ContentService, FILE_STORAGE],
})
export class ContentModule {}
