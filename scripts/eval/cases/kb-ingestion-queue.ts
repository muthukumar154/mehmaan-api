import { BadRequestException, ConflictException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { ConfigService } from '../../../src/config/config.service';
import type { FileStorage } from '../../../src/content/storage/file-storage';
import { CHUNKER_VERSION } from '../../../src/knowledge/chunking';
import { DocumentParseError } from '../../../src/knowledge/document-parser';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import {
  isPermanentFailure,
  KnowledgeIngestionWorker,
  retryDelay,
} from '../../../src/knowledge/ingestion.worker';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { kbClient } from '../../../src/prisma/kb.client';
import { assert, assertEqual } from '../assert';
import { kbSchemaMissing } from '../kb-schema';

/**
 * The ingestion queue against the real Postgres project, under a throwaway
 * hotel id: queued → live, duplicate saves, out-of-order finishes, removal
 * while queued, permanent and transient failures, retry, and lease expiry.
 * Jobs are claimed scoped to that hotel, so the eval never runs a real one.
 */

class MemoryStorage implements FileStorage {
  readonly files = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<void> {
    this.files.set(key, bytes);
  }
  async stream(key: string): Promise<Readable | null> {
    const bytes = this.files.get(key);
    return bytes ? Readable.from([bytes]) : null;
  }
  async remove(key: string): Promise<void> {
    this.files.delete(key);
  }
}

const POOL_V1 = '# Pool\n\nThe rooftop pool is open from 7 am to 9 pm.';
const POOL_V2 = '# Pool\n\nThe rooftop pool is open from 6 am to 10 pm.';
const POOL_V3 = '# Pool\n\nThe rooftop pool is closed for repairs until March.';

export const kbIngestionQueueCase = {
  name: 'kb-ingestion-queue',
  async run(): Promise<void> {
    // ── Pure policy ────────────────────────────────────────────────────
    assertEqual(retryDelay(1), 60_000, 'first retry after a minute');
    assertEqual(retryDelay(2), 5 * 60_000, 'second after five');
    assertEqual(retryDelay(3), 15 * 60_000, 'third after fifteen');
    assertEqual(retryDelay(9), 15 * 60_000, 'capped');
    assert(isPermanentFailure(new DocumentParseError('scanned')), 'parse errors are permanent');
    assert(isPermanentFailure(new BadRequestException('x')), 'bad input is permanent');
    assert(!isPermanentFailure(new Error('ECONNRESET')), 'network errors are retried');

    const missing = await kbSchemaMissing();
    if (missing) {
      console.log(`  database part skipped: ${missing}`);
      return;
    }

    process.env.EMBEDDING_PROVIDER = 'fake';
    const hotelId = `kb-eval-queue-${Date.now()}`;
    const config = new ConfigService();
    const repo = new KnowledgeRepository();
    const embeddings = new EmbeddingsService(config);
    const storage = new MemoryStorage();
    const ingestion = new IngestionService(repo, embeddings, undefined, undefined, storage);
    const worker = new KnowledgeIngestionWorker(repo, ingestion);
    const text = (body: string, externalKey = 'pool') => ({
      hotelId,
      type: 'amenities' as const,
      externalKey,
      title: 'Pool',
      body,
    });
    const jobFor = (sourceId: string) =>
      kbClient.knowledgeIngestionJob.findFirst({
        where: { sourceId },
        orderBy: { createdAt: 'desc' },
      });
    /**
     * Drains this hotel's due jobs, then waits until the source's job has
     * settled. A running API's worker shares the queue and may take a job
     * first; the outcome must be the same whichever worker ran it.
     */
    const drainAndSettle = async (sourceId: string): Promise<void> => {
      await worker.drain(hotelId);
      for (let wait = 0; wait < 40; wait += 1) {
        const job = await jobFor(sourceId);
        if (!job || job.status === 'done' || job.status === 'failed') return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`job for ${sourceId} did not settle`);
    };

    try {
      // ── Queued, then live ────────────────────────────────────────────
      const first = await ingestion.enqueue(text(POOL_V1));
      assertEqual(first.status, 'queued', 'new text is queued');
      let source = await repo.findSource(first.sourceId);
      assertEqual(source?.status, 'processing', 'queued source is processing');
      assertEqual(source?.active, false, 'queued source is not retrievable');

      await drainAndSettle(first.sourceId);
      source = await repo.findSource(first.sourceId);
      assertEqual(source?.status, 'active', 'processed source is active');
      assert(source?.active, 'processed source is retrievable');
      const metadata = source?.metadata as Record<string, unknown>;
      assertEqual(metadata.chunkerVersion, CHUNKER_VERSION, 'chunker version recorded');
      assertEqual(metadata.embeddingModel, embeddings.model, 'embedding model recorded');
      assertEqual((await jobFor(first.sourceId))?.status, 'done', 'job done');

      const again = await ingestion.enqueue(text(POOL_V1));
      assertEqual(again.status, 'reused', 'identical text is not re-queued');
      assertEqual(again.sourceId, first.sourceId, 'reuse points at the live version');

      // ── Double save of the same new text ─────────────────────────────
      const second = await ingestion.enqueue(text(POOL_V2));
      const doubleClick = await ingestion.enqueue(text(POOL_V2));
      assertEqual(
        doubleClick.sourceId,
        second.sourceId,
        'second Save answers with the queued version',
      );
      assertEqual(
        await kbClient.knowledgeIngestionJob.count({ where: { hotelId, status: 'pending' } }),
        1,
        'only one job queued',
      );

      // ── Out-of-order finish: the newer version wins ──────────────────
      const third = await ingestion.enqueue(text(POOL_V3));
      assertEqual(await ingestion.processSource(third.sourceId), 'active', 'v3 finishes first');
      assertEqual(
        await ingestion.processSource(second.sourceId),
        'gone',
        'v2 finishing late does not replace v3',
      );
      // Only the live version is kept.
      assertEqual(await repo.findSource(first.sourceId), null, 'v1 deleted');
      assertEqual(await repo.findSource(second.sourceId), null, 'v2 deleted');
      const live = await repo.latestSource(hotelId, 'pool');
      assertEqual(live?.id, third.sourceId, 'v3 is the live version');
      // The remaining jobs complete as no-ops.
      await drainAndSettle(second.sourceId);
      await drainAndSettle(third.sourceId);
      assertEqual(
        (await repo.findSource(third.sourceId))?.active,
        true,
        'v3 still live after drain',
      );

      // ── Removed while queued ─────────────────────────────────────────
      const queuedThenRemoved = await ingestion.enqueue(text('# Gym\n\nOpen 24 hours.', 'gym'));
      await ingestion.remove(hotelId, 'gym');
      await worker.drain(hotelId);
      const removed = await repo.findSource(queuedThenRemoved.sourceId);
      assertEqual(removed?.status, 'removed', 'removed source stays removed');
      assertEqual(removed?.active, false, 'removed source never goes live');

      // ── Permanent failure, then retry ────────────────────────────────
      const broken = await ingestion.enqueueDocument({
        hotelId,
        type: 'other',
        externalKey: 'doc-broken',
        title: 'Broken brochure',
        bytes: Buffer.from('%PDF-1.4 not really a pdf'),
        file: { kind: 'pdf', mimeType: 'application/pdf', extension: 'pdf' },
        fileName: 'brochure.pdf',
        replace: false,
      });
      assert(storage.files.has(`kb/${hotelId}/doc-broken/v1.pdf`), 'original file stored');
      await drainAndSettle(broken.sourceId);
      const failed = await repo.findSource(broken.sourceId);
      assertEqual(failed?.status, 'failed', 'unparseable document fails');
      assert(failed?.failureReason, 'failure has a reason');
      const failedJob = await jobFor(broken.sourceId);
      assertEqual(failedJob?.status, 'failed', 'job failed');
      assertEqual(failedJob?.attempts, 1, 'a permanent failure is not retried');

      const retried = await ingestion.retry(hotelId, 'doc-broken');
      assertEqual(retried.status, 'queued', 'retry queues again');
      assertEqual(
        (await repo.findSource(broken.sourceId))?.status,
        'processing',
        'retry resets status',
      );
      await drainAndSettle(broken.sourceId);
      assertEqual((await repo.findSource(broken.sourceId))?.status, 'failed', 'still fails');

      let threw: unknown = null;
      try {
        await ingestion.retry(hotelId, 'pool');
      } catch (error) {
        threw = error;
      }
      assert(threw instanceof BadRequestException, 'only failed sources can be retried');

      threw = null;
      try {
        await ingestion.enqueueDocument({
          hotelId,
          type: 'other',
          externalKey: 'doc-broken',
          title: 'Another brochure',
          bytes: Buffer.from('# Other\n\nText'),
          file: { kind: 'markdown', mimeType: 'text/markdown', extension: 'md' },
          fileName: 'other.md',
          replace: false,
        });
      } catch (error) {
        threw = error;
      }
      assert(threw instanceof ConflictException, 'an existing key needs replace=true');

      const replaced = await ingestion.enqueueDocument({
        hotelId,
        type: 'other',
        externalKey: 'doc-broken',
        title: 'Brochure',
        bytes: Buffer.from('# Brochure\n\nWe have a rooftop pool and a spa.'),
        file: { kind: 'markdown', mimeType: 'text/markdown', extension: 'md' },
        fileName: 'brochure.md',
        replace: true,
      });
      await drainAndSettle(replaced.sourceId);
      const fixed = await repo.findSource(replaced.sourceId);
      assertEqual(fixed?.status, 'active', 'replacement file goes live');
      assertEqual(fixed?.version, 2, 'replacement is a new version');
      assert(
        String((fixed?.metadata as Record<string, unknown>).body).includes('rooftop pool'),
        'extracted text stored for the editor',
      );

      // ── Transient failure: retried with backoff ──────────────────────
      let calls = 0;
      const flaky = Object.create(embeddings) as EmbeddingsService;
      flaky.embedDocuments = async (texts: string[]) => {
        calls += 1;
        if (calls === 1) throw new Error('ECONNRESET');
        return embeddings.embedDocuments(texts);
      };
      const flakyIngestion = new IngestionService(repo, flaky, undefined, undefined, storage);
      const flakyWorker = new KnowledgeIngestionWorker(repo, flakyIngestion);
      const spa = await flakyIngestion.enqueue(text('# Spa\n\nMassages from 10 am.', 'spa'));
      // Claimed here, scoped to this hotel, so the injected failure is what runs.
      const firstTry = await repo.claimJob(60_000, hotelId);
      if (!firstTry) {
        console.log('  transient-failure check skipped: a running worker took the job first');
        await drainAndSettle(spa.sourceId);
      } else {
        await flakyWorker.runJob(firstTry);
        const waiting = await jobFor(spa.sourceId);
        assertEqual(waiting?.status, 'pending', 'transient failure goes back to pending');
        assert(waiting && waiting.lastError?.includes('ECONNRESET'), 'error recorded');
        assertEqual(
          (await repo.findSource(spa.sourceId))?.status,
          'processing',
          'source still processing',
        );
        assertEqual(await flakyWorker.drain(hotelId), 0, 'not due yet');
        const due = await kbClient.$queryRaw<Array<{ later: boolean }>>`
          SELECT next_attempt_at > now() + interval '30 seconds' AS later
          FROM knowledge_ingestion_jobs WHERE id = ${waiting.id}::uuid
        `;
        assert(due[0]?.later, 'retry is delayed (database clock)');
        await kbClient.$executeRaw`
          UPDATE knowledge_ingestion_jobs SET next_attempt_at = now() - interval '1 second'
          WHERE id = ${waiting.id}::uuid
        `;
        const secondTry = await repo.claimJob(60_000, hotelId);
        if (secondTry) await flakyWorker.runJob(secondTry);
        await drainAndSettle(spa.sourceId);
      }
      assertEqual(
        (await repo.findSource(spa.sourceId))?.status,
        'active',
        'second attempt succeeds',
      );

      // ── Lease expiry: a crashed worker's job is picked up again ──────
      const bar = await ingestion.enqueue(text('# Bar\n\nOpen until midnight.', 'bar'));
      const crashed = await repo.claimJob(1_500, hotelId);
      assert(crashed, 'claimed');
      assertEqual(await repo.claimJob(60_000, hotelId), null, 'a leased job is not claimed twice');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      // A running API's worker may reclaim it first: that is the point of the
      // lease, so either worker doing it passes.
      const reclaimed = await repo.claimJob(60_000, hotelId);
      if (reclaimed) {
        assertEqual(reclaimed.id, crashed.id, 'expired lease is reclaimed');
        assertEqual(reclaimed.attempts, 2, 'the reclaim counts as an attempt');
        await ingestion.processSource(bar.sourceId);
        await repo.completeJob(reclaimed.id);
      } else {
        for (let wait = 0; wait < 30; wait += 1) {
          if ((await jobFor(bar.sourceId))?.status === 'done') break;
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        const job = await jobFor(bar.sourceId);
        assert(job && job.attempts >= 2, 'reclaimed by another worker');
      }
      assertEqual(
        (await repo.findSource(bar.sourceId))?.status,
        'active',
        'reclaimed job completes',
      );
    } finally {
      await repo.deleteHotelData(hotelId);
    }
  },
};
