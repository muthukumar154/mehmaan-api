import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { LocalDiskStorage } from '../../src/content/storage/local-disk.storage';
import { AnswerCacheService } from '../../src/knowledge/answer-cache.service';
import { IngestionService } from '../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../src/knowledge/knowledge.repository';
import { EmbeddingsService } from '../../src/llm/embeddings.service';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';

/**
 * Re-chunks and re-embeds live knowledge sources whose chunker version or
 * embedding model is out of date. Up-to-date sources are skipped.
 *
 *   pnpm kb:reindex                 every hotel
 *   pnpm kb:reindex pilot-hotel     one hotel
 *   pnpm kb:reindex pilot-hotel --force   every source, even current ones
 *
 * Each source is replaced atomically: guests keep getting answers from the old
 * version until the new one is complete.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const slug = args.find((arg) => !arg.startsWith('--'));

  const config = new ConfigService();
  const hotels = new HotelRepository();
  const repo = new KnowledgeRepository();
  const embeddings = new EmbeddingsService(config);
  const cache = new AnswerCacheService(embeddings, config);
  const ingestion = new IngestionService(
    repo,
    embeddings,
    hotels,
    cache,
    new LocalDiskStorage(config),
  );

  let hotelId: string | undefined;
  if (slug) {
    const hotel = await hotels.findBySlug(slug);
    if (!hotel) throw new Error(`No hotel with slug "${slug}".`);
    hotelId = hotel.id;
  }

  const sources = await repo.listLiveSources(hotelId);
  console.log(
    `Checking ${sources.length} live sources${slug ? ` for ${slug}` : ''} (${embeddings.provider}/${embeddings.model})\n`,
  );

  const counts = { reindexed: 0, current: 0, busy: 0, failed: 0 };
  for (const source of sources) {
    try {
      const outcome = await ingestion.reindex(source, { force });
      counts[outcome] += 1;
      if (outcome !== 'current')
        console.log(`${outcome === 'reindexed' ? '+' : '~'} ${source.externalKey} (${outcome})`);
    } catch (error) {
      counts.failed += 1;
      console.error(`! ${source.externalKey}: ${(error as Error).message}`);
    }
  }

  console.log(
    `\nreindexed ${counts.reindexed}, already current ${counts.current}, busy ${counts.busy}, failed ${counts.failed}`,
  );
  if (counts.failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('KB reindex failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
