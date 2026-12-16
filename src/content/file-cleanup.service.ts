import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import { FILE_STORAGE, type FileStorage } from './storage/file-storage';

const RUN_EVERY_MS = 6 * 60 * 60 * 1_000;
const FIRST_RUN_AFTER_MS = 2 * 60 * 1_000;
/** Uploads get a day to be attached to an item before they are removed. */
export const UNUSED_FILE_AGE_MS = 24 * 60 * 60 * 1_000;

/**
 * Removes catalogue files nothing uses: uploads never attached to an item,
 * and photos or PDFs an item no longer lists.
 */
@Injectable()
export class ContentFileCleanupService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ContentFileCleanupService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly repo: ContentRepository,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  onApplicationBootstrap(): void {
    const run = () =>
      void this.sweep().catch((error: Error) => {
        this.logger.warn(`Content file cleanup failed: ${error.message}`);
      });
    this.timers = [setTimeout(run, FIRST_RUN_AFTER_MS), setInterval(run, RUN_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  async sweep(now = new Date()): Promise<{ removed: number }> {
    const unused = await this.repo.listUnusedFiles(new Date(now.getTime() - UNUSED_FILE_AGE_MS));
    for (const file of unused) {
      if (file.storageKey) await this.storage.remove(file.storageKey);
      await this.repo.deleteFile(file.id);
    }
    if (unused.length) this.logger.log(`Removed ${unused.length} unused content file(s)`);
    return { removed: unused.length };
  }
}
