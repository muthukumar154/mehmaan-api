import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { fileStorageProvider } from '../../src/content/storage/storage.provider';
import type { FileStorage } from '../../src/content/storage/file-storage';
import { industryOf } from '../../src/hotels/industry';
import { ImageEmbeddingsService } from '../../src/llm/image-embeddings.service';
import { AiUsageRepository } from '../../src/prisma/mongo/repositories/ai-usage.repository';
import { ContentRepository } from '../../src/prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { ListingRepository } from '../../src/prisma/mongo/repositories/listing.repository';
import { ProductImageVectorRepository } from '../../src/prisma/mongo/repositories/product-image-vector.repository';
import { ProductRepository } from '../../src/prisma/mongo/repositories/product.repository';
import { ImageSearchService } from '../../src/retail/image-search';
import { ProductsService } from '../../src/retail/products/products.service';

/**
 * Makes shops' product photos findable by photo. Photos that already have a
 * vector of the current model are skipped, so it is safe to run again.
 * Saving a product does this by itself; this is for photos saved before.
 *
 *   pnpm images:backfill          every shop
 *   pnpm images:backfill rebel    one shop
 */
async function main(): Promise<void> {
  const slug = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  const config = new ConfigService();
  const embeddings = new ImageEmbeddingsService(config);
  if (!embeddings.enabled) throw new Error('Set IMAGE_EMBED_URL (and IMAGE_EMBED_KEY) first.');
  const storage = (
    fileStorageProvider as { useFactory: (c: ConfigService) => FileStorage }
  ).useFactory(config);
  const hotels = new HotelRepository();
  const content = new ContentRepository();
  const search = new ImageSearchService(
    new ProductsService(new ProductRepository(), content, config),
    embeddings,
    new ProductImageVectorRepository(),
    content,
    new AiUsageRepository(),
    { changed: () => Promise.resolve() } as never,
    storage,
    undefined,
    new ListingRepository(),
  );

  const shops = slug
    ? [await hotels.findBySlug(slug)].filter((shop) => shop !== null)
    : (await hotels.list({ take: 10_000 })).filter((shop) =>
        ['retail', 'realty'].includes(industryOf(shop)),
      );
  if (slug && !shops.length) throw new Error(`No shop with slug "${slug}".`);
  console.log(`Photo search for ${shops.length} shops (${await embeddings.model()})\n`);

  let failed = 0;
  for (const shop of shops) {
    try {
      const started = Date.now();
      const made = await search.sync(shop.id);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (industryOf(shop) === 'realty') {
        const { listings, ready } = await search.listingStatus(shop.id);
        console.log(
          `${shop.slug}: ${made} photos in ${seconds}s, ${ready}/${listings} listings ready`,
        );
      } else {
        const { products, ready } = await search.status(shop.id);
        console.log(
          `${shop.slug}: ${made} photos in ${seconds}s, ${ready}/${products} products ready`,
        );
      }
    } catch (error) {
      failed += 1;
      console.error(`${shop.slug}: failed: ${(error as Error).message}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
