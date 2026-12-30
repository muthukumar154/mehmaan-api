import { Injectable, Logger } from '@nestjs/common';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';

export const PRODUCT_SEARCH_JOB = 'product.search_sync';
/** Product photos as vectors, for search by photo. */
export const PRODUCT_IMAGE_JOB = 'product.image_sync';

/**
 * Edits within this window share one job, so an import of 500 products is one
 * run. The job starts after its window ends, so it sees every edit made in it.
 */
const WINDOW_MS = 15_000;
const DELAY_MS = 2_000;

/**
 * Asks for a shop's products to be made searchable by meaning again. Kept
 * apart from the search itself, so saving a product needs nothing more than
 * the job queue. Never throws: a product is saved even if this fails.
 */
@Injectable()
export class ProductSearchQueue {
  private readonly logger = new Logger(ProductSearchQueue.name);

  constructor(private readonly jobs: OutboxJobRepository) {}

  /** Photos only: a real-estate listing's photos changed. Never throws. */
  async photosChanged(hotelId: string): Promise<void> {
    const window = Math.floor(Date.now() / WINDOW_MS);
    try {
      await this.jobs.enqueue({
        type: PRODUCT_IMAGE_JOB,
        payload: { hotelId },
        idempotencyKey: `${PRODUCT_IMAGE_JOB}:${hotelId}:${window}`,
        orderingKey: `${PRODUCT_IMAGE_JOB}:${hotelId}`,
        runAt: new Date((window + 1) * WINDOW_MS + DELAY_MS),
      });
    } catch (error) {
      this.logger.warn(`Photo sync not queued for ${hotelId}: ${(error as Error).message}`);
    }
  }

  /** Both searches: by words and meaning, and by photo. */
  async changed(hotelId: string): Promise<void> {
    const window = Math.floor(Date.now() / WINDOW_MS);
    for (const type of [PRODUCT_SEARCH_JOB, PRODUCT_IMAGE_JOB]) {
      try {
        await this.jobs.enqueue({
          type,
          payload: { hotelId },
          idempotencyKey: `${type}:${hotelId}:${window}`,
          orderingKey: `${type}:${hotelId}`,
          runAt: new Date((window + 1) * WINDOW_MS + DELAY_MS),
        });
      } catch (error) {
        this.logger.warn(`${type} not queued for ${hotelId}: ${(error as Error).message}`);
      }
    }
  }
}
