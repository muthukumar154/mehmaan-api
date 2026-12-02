import { ConfigService } from '../../../src/config/config.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { buildContext, RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { assert, assertEqual } from '../assert';

/**
 * End-to-end knowledge-base eval against the real Postgres project.
 *
 * Ingestion, versioning, retirement, hybrid retrieval, overrides and context
 * assembly all run against a throwaway hotel id, which is deleted afterwards.
 * Embeddings are forced to the deterministic provider so the assertions are
 * stable and no API credits are spent.
 */

const DINING_V1 = `# Neem

Breakfast is served from 7:00 am to 10:30 am. Dinner is from 7:00 pm to 11:00 pm.

## Room service

Room service runs 24 hours, with a tray charge after 11:00 pm.`;

const DINING_V2 = `# Neem

Breakfast is served from 7:00 am to 10:30 am. Dinner is now from 6:30 pm to 11:30 pm.

## Room service

Room service runs 24 hours, with no tray charge.`;

const PETS = `# Pets

Pilot Hotel does not accept pets, with the exception of registered assistance dogs.

Smoking is not allowed indoors.`;

const AIRPORT = `# Airport transfers

The airport is 8 km away. The hotel pickup costs INR 1,200 per car and must be
booked at least 4 hours before arrival with the flight number.`;

export const kbRetrievalCase = {
  name: 'kb-retrieval',
  async run(): Promise<void> {
    if (!process.env.KB_DATABASE_URL?.trim()) {
      console.log('  skipped: KB_DATABASE_URL is not set');
      return;
    }

    // Deterministic and free; also keeps the eval independent of API quotas.
    process.env.EMBEDDING_PROVIDER = 'fake';

    const hotelId = `kb-eval-${Date.now()}`;
    const config = new ConfigService();
    const repo = new KnowledgeRepository();
    const embeddings = new EmbeddingsService(config);
    const ingestion = new IngestionService(repo, embeddings);
    const retrieval = new RetrievalService(repo, embeddings);

    try {
      const dining = await ingestion.ingest({
        hotelId,
        type: 'dining',
        externalKey: 'dining',
        title: 'Neem Dining',
        body: DINING_V1,
      });
      const petDoc = await ingestion.ingest({
        hotelId,
        type: 'policies',
        externalKey: 'pets',
        title: 'Pet Policy',
        body: PETS,
      });
      const airportDoc = await ingestion.ingest({
        hotelId,
        type: 'location',
        externalKey: 'airport',
        title: 'Airport Transfers',
        body: AIRPORT,
      });

      assertEqual(dining.reused, false, 'first ingest writes');
      assert(dining.chunks >= 1, 'dining produced chunks');
      assertEqual(
        await repo.countChunks(hotelId),
        dining.chunks + petDoc.chunks + airportDoc.chunks,
        'active chunk count',
      );

      // Idempotent re-ingest: same content, same version, no extra chunks.
      const replay = await ingestion.ingest({
        hotelId,
        type: 'dining',
        externalKey: 'dining',
        title: 'Neem Dining',
        body: DINING_V1,
      });
      assertEqual(replay.reused, true, 'replay is a no-op');
      assertEqual(replay.version, dining.version, 'replay keeps version');

      // Hybrid retrieval finds exact topics and tolerates a typo.
      const airport = await retrieval.search(hotelId, 'airport pickup cost', { limit: 3 });
      assertEqual(airport.chunks[0].sourceTitle, 'Airport Transfers', 'airport query');
      assertEqual(airport.degraded.length, 0, 'no degraded search');
      assertEqual(airport.embeddingProvider, 'fake', 'deterministic provider');

      const typo = await retrieval.search(hotelId, 'resturant timing', { limit: 3 });
      assert(
        typo.chunks.some((chunk) => chunk.sourceTitle === 'Neem Dining'),
        'typo query reaches dining chunk',
      );

      const pets = await retrieval.search(hotelId, 'can we bring pets', { limit: 3 });
      assertEqual(pets.chunks[0].sourceTitle, 'Pet Policy', 'pets query');
      assert(
        pets.chunks[0].content.toLowerCase().includes('does not accept pets'),
        'pets answer text',
      );

      // Context assembly only reports chunks it actually included.
      const context = buildContext(airport.chunks, airport.overrides);
      assert(context.text.includes('Airport Transfers'), 'context includes source');
      assertEqual(
        context.usedChunkIds.length,
        airport.chunks.length,
        'context uses retrieved chunks',
      );

      // A changed document becomes v2 and the old chunks stop being retrievable.
      const updated = await ingestion.ingest({
        hotelId,
        type: 'dining',
        externalKey: 'dining',
        title: 'Neem Dining',
        body: DINING_V2,
      });
      assertEqual(updated.reused, false, 'changed content re-ingests');
      assertEqual(updated.version, dining.version + 1, 'version increments');

      const dinner = await retrieval.search(hotelId, 'dinner timings', { limit: 5 });
      assert(
        dinner.chunks.some((chunk) => chunk.content.includes('6:30 pm')),
        'new content is retrievable',
      );
      assert(
        !dinner.chunks.some((chunk) => chunk.content.includes('7:00 pm to 11:00 pm')),
        'superseded content is retired',
      );

      // Overrides with a live window are surfaced; expired ones are not.
      const live = await repo.createOverride({
        hotelId,
        title: 'Pool notice',
        body: 'The rooftop pool is closed for maintenance until 5 December.',
      });
      const expired = await repo.createOverride({
        hotelId,
        title: 'Old notice',
        body: 'This notice has expired and must not be shown.',
        effectiveTo: new Date(Date.now() - 60_000),
      });

      const withOverride = await retrieval.search(hotelId, 'pool timing', { limit: 2 });
      assertEqual(withOverride.overrides.length, 1, 'only the live override is returned');
      assertEqual(withOverride.overrides[0].id, live.id, 'live override id');
      assert(
        !withOverride.overrides.some((override) => override.id === expired.id),
        'expired override hidden',
      );

      // Removing a source retires all of its versions.
      const removed = await ingestion.remove(hotelId, 'pets');
      assert(removed.retiredVersions >= 1, 'pets retired');
      const afterRemoval = await retrieval.search(hotelId, 'can we bring pets', { limit: 5 });
      assert(
        !afterRemoval.chunks.some((chunk) => chunk.sourceTitle === 'Pet Policy'),
        'removed source is not retrievable',
      );
      assertEqual(
        await repo.countChunks(hotelId),
        updated.chunks + airportDoc.chunks,
        'chunk count after removal',
      );
    } finally {
      await repo.deleteHotelData(hotelId);
    }
  },
};
