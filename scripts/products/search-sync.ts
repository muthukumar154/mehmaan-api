import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { industryOf } from '../../src/hotels/industry';
import { EmbeddingsService } from '../../src/llm/embeddings.service';
import { ContentRepository } from '../../src/prisma/mongo/repositories/content.repository';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import { ProductRepository } from '../../src/prisma/mongo/repositories/product.repository';
import { ProductVectorRepository } from '../../src/prisma/mongo/repositories/product-vector.repository';
import { ProductSearchService } from '../../src/retail/product-search';
import { ProductsService } from '../../src/retail/products/products.service';

/**
 * Makes shops' products searchable by meaning. Products whose text and
 * embedding model are unchanged are skipped, so it is safe to run again.
 * Saving a product does this by itself; this is for products saved before.
 *
 *   pnpm products:search-sync          every shop
 *   pnpm products:search-sync rebel    one shop
 */
async function main(): Promise<void> {
  const slug = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  const config = new ConfigService();
  const hotels = new HotelRepository();
  const embeddings = new EmbeddingsService(config);
  const search = new ProductSearchService(
    new ProductsService(new ProductRepository(), new ContentRepository(), config),
    embeddings,
    new ProductVectorRepository(),
    { changed: () => Promise.resolve() } as never,
  );

  const shops = slug
    ? [await hotels.findBySlug(slug)].filter((shop) => shop !== null)
    : (await hotels.list({ take: 10_000 })).filter((shop) => industryOf(shop) === 'retail');
  if (slug && !shops.length) throw new Error(`No shop with slug "${slug}".`);
  console.log(`Search for ${shops.length} shops (${embeddings.provider}/${embeddings.model})\n`);

  let failed = 0;
  for (const shop of shops) {
    try {
      const changed = await search.sync(shop.id);
      const { products, ready } = await search.status(shop.id);
      console.log(`${shop.slug}: ${changed} embedded, ${ready}/${products} ready`);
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
