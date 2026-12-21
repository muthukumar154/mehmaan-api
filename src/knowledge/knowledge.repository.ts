import { Injectable } from '@nestjs/common';
import { Prisma, type KnowledgeSource } from '../generated/prisma-kb';
import { kbClient } from '../prisma/kb.client';

/**
 * Postgres access for the knowledge base.
 *
 * Everything above this file works with plain objects; the pgvector casts,
 * ranking SQL and text-format embedding parsing stay here. Prisma's schema
 * marks `vector(1536)` and `tsvector` as Unsupported, so those columns are
 * written and read through parameterised raw SQL.
 */

export interface RetrievedChunk {
  id: string;
  sourceId: string;
  sourceTitle: string;
  sourceType: string;
  chunkIndex: number;
  content: string;
  score: number;
}

export interface ChunkWrite {
  sourceId: string;
  hotelId: string;
  chunkIndex: number;
  content: string;
  embedding: number[];
}

/**
 * Hotel ids starting with this are synthetic eval hotels. The shared
 * ingestion worker never claims their jobs; evals drain them themselves.
 */
export const EVAL_HOTEL_PREFIX = 'kb-eval-';

export interface ClaimedJob {
  id: string;
  sourceId: string;
  hotelId: string;
  attempts: number;
  maxAttempts: number;
}

export interface SourceInput {
  hotelId: string;
  type: string;
  title: string;
  externalKey: string;
  version: number;
  metadata: Prisma.InputJsonValue;
}

/** pgvector accepts and returns vectors as text: `[0.1,-0.2,...]`. */
export function toVectorLiteral(embedding: number[]): string {
  if (!embedding.length) throw new Error('Cannot build a vector literal from an empty array.');
  const parts = new Array<string>(embedding.length);
  for (let index = 0; index < embedding.length; index += 1) {
    const value = embedding[index];
    if (!Number.isFinite(value)) throw new Error('Embedding contains a non-finite value.');
    parts[index] = value.toFixed(6);
  }
  return `[${parts.join(',')}]`;
}

export function parseVectorLiteral(value: string): number[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'number')) {
    throw new Error('Unexpected vector format from Postgres.');
  }
  return parsed;
}

/** pgvector added iterative index scans in 0.8.0. */
export function supportsIterativeScan(version: string | null): boolean {
  if (!version) return false;
  const [major, minor] = version.split('.').map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 0 || minor >= 8;
}

export interface VectorScanPlan {
  iterative: boolean;
  /** `SET LOCAL` statements; values are computed integers, never user input. */
  settings: string[];
}

/** Session settings for a hotel-filtered HNSW search. Pure, for the eval. */
export function vectorScanPlan(version: string | null, limit: number): VectorScanPlan {
  const efSearch = Math.min(1_000, Math.max(100, Math.trunc(limit) * 4));
  if (supportsIterativeScan(version)) {
    return {
      iterative: true,
      settings: [
        `SET LOCAL hnsw.ef_search = ${efSearch}`,
        'SET LOCAL hnsw.iterative_scan = relaxed_order',
        'SET LOCAL hnsw.max_scan_tuples = 20000',
      ],
    };
  }
  return { iterative: false, settings: [`SET LOCAL hnsw.ef_search = ${efSearch}`] };
}

@Injectable()
export class KnowledgeRepository {
  private readonly client = kbClient;
  private vectorVersion: Promise<string | null> | null = null;

  // ── Sources ─────────────────────────────────────────────────────────

  findLatestSource(hotelId: string, externalKey: string): Promise<KnowledgeSource | null> {
    return this.client.knowledgeSource.findFirst({
      where: { hotelId, externalKey },
      orderBy: { version: 'desc' },
    });
  }

  /** The newest version of one source, active or retired. */
  latestSource(hotelId: string, externalKey: string): Promise<KnowledgeSource | null> {
    return this.client.knowledgeSource.findFirst({
      where: { hotelId, externalKey },
      orderBy: { version: 'desc' },
    });
  }

  /** A source's chunks in order, used to rebuild text for sources stored before bodies were kept. */
  async chunkTexts(sourceId: string): Promise<string[]> {
    const chunks = await this.client.knowledgeChunk.findMany({
      where: { sourceId },
      orderBy: { chunkIndex: 'asc' },
      select: { content: true },
    });
    return chunks.map((chunk) => chunk.content);
  }

  listSources(hotelId: string): Promise<KnowledgeSource[]> {
    return this.client.knowledgeSource.findMany({
      where: { hotelId },
      orderBy: [{ externalKey: 'asc' }, { version: 'desc' }],
    });
  }

  createSource(input: SourceInput): Promise<KnowledgeSource> {
    return this.client.knowledgeSource.create({
      data: {
        hotelId: input.hotelId,
        type: input.type,
        title: input.title,
        externalKey: input.externalKey,
        version: input.version,
        // Inactive until its chunks are written, so retrieval never sees a
        // half-built source.
        active: false,
        status: 'processing',
        metadata: input.metadata,
      },
    });
  }

  findSource(id: string): Promise<KnowledgeSource | null> {
    return this.client.knowledgeSource.findUnique({ where: { id } });
  }

  async updateSourceMetadata(id: string, metadata: Prisma.InputJsonValue): Promise<void> {
    await this.client.knowledgeSource.update({ where: { id }, data: { metadata } });
  }

  async markSourceFailed(id: string, reason: string): Promise<void> {
    await this.client.knowledgeSource.updateMany({
      where: { id, status: 'processing' },
      data: { status: 'failed', active: false, failureReason: reason.slice(0, 500) },
    });
  }

  /** Clears chunks left by an attempt that failed before promotion. */
  async deleteChunks(sourceId: string): Promise<void> {
    await this.client.knowledgeChunk.deleteMany({ where: { sourceId } });
  }

  // ── Ingestion jobs ──────────────────────────────────────────────────

  /**
   * Due times are always the database's clock: the claim compares them with
   * now(), and an app server running a second ahead would otherwise queue a
   * job that is not due yet.
   */
  async enqueueJob(sourceId: string, hotelId: string): Promise<string> {
    const rows = await this.client.$queryRaw<Array<{ id: string }>>`
      INSERT INTO knowledge_ingestion_jobs (source_id, hotel_id, status, next_attempt_at, created_at, updated_at)
      VALUES (${sourceId}::uuid, ${hotelId}, 'pending', now(), now(), now())
      RETURNING id::text AS id
    `;
    return rows[0].id;
  }

  /**
   * Claims the oldest due job, or one whose lease ran out (a crashed worker).
   * `FOR UPDATE SKIP LOCKED` makes the claim atomic across processes, so two
   * workers can never pick the same job.
   */
  async claimJob(leaseMs: number, hotelId?: string): Promise<ClaimedJob | null> {
    // Scoped claims are for evals and scripts that must never touch another
    // hotel's jobs. The shared worker claims across all hotels except the
    // synthetic eval hotels: their data must never be embedded for real.
    const scope = hotelId
      ? Prisma.sql`AND hotel_id = ${hotelId}`
      : Prisma.sql`AND hotel_id NOT LIKE ${`${EVAL_HOTEL_PREFIX}%`}`;
    const rows = await this.client.$queryRaw<ClaimedJob[]>`
      UPDATE knowledge_ingestion_jobs
      SET status = 'running',
          attempts = attempts + 1,
          lease_until = now() + (${leaseMs}::int * interval '1 millisecond'),
          updated_at = now()
      WHERE id = (
        SELECT id FROM knowledge_ingestion_jobs
        WHERE ((status = 'pending' AND next_attempt_at <= now())
           OR (status = 'running' AND lease_until < now()))
          ${scope}
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id::text AS id, source_id::text AS "sourceId", hotel_id AS "hotelId",
                attempts, max_attempts AS "maxAttempts"
    `;
    return rows[0] ?? null;
  }

  async extendLease(jobId: string, leaseMs: number): Promise<void> {
    await this.client.$executeRaw`
      UPDATE knowledge_ingestion_jobs
      SET lease_until = now() + (${leaseMs}::int * interval '1 millisecond'), updated_at = now()
      WHERE id = ${jobId}::uuid AND status = 'running'
    `;
  }

  async completeJob(jobId: string): Promise<void> {
    await this.client.knowledgeIngestionJob.update({
      where: { id: jobId },
      data: { status: 'done', leaseUntil: null, lastError: null },
    });
  }

  /** `retryInMs` null means give up. The delay runs on the database clock. */
  async failJob(jobId: string, error: string, retryInMs: number | null): Promise<void> {
    const message = error.slice(0, 1_000);
    if (retryInMs === null) {
      await this.client.$executeRaw`
        UPDATE knowledge_ingestion_jobs
        SET status = 'failed', lease_until = NULL, last_error = ${message}, updated_at = now()
        WHERE id = ${jobId}::uuid
      `;
      return;
    }
    await this.client.$executeRaw`
      UPDATE knowledge_ingestion_jobs
      SET status = 'pending', lease_until = NULL, last_error = ${message},
          next_attempt_at = now() + (${retryInMs}::int * interval '1 millisecond'),
          updated_at = now()
      WHERE id = ${jobId}::uuid
    `;
  }

  /** Puts a failed version back in the queue. */
  async requeueSource(source: KnowledgeSource): Promise<string> {
    await this.client.knowledgeSource.update({
      where: { id: source.id },
      data: { status: 'processing', failureReason: null, active: false },
    });
    return this.enqueueJob(source.id, source.hotelId);
  }

  async jobCounts(): Promise<Record<string, number>> {
    const groups = await this.client.knowledgeIngestionJob.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((group) => [group.status, group._count._all]));
  }

  insertChunks(chunks: ChunkWrite[]): Promise<number> {
    if (!chunks.length) return Promise.resolve(0);

    const values = chunks.map(
      (chunk) => Prisma.sql`(
        ${chunk.sourceId}::uuid,
        ${chunk.hotelId},
        ${chunk.chunkIndex},
        ${chunk.content},
        ${toVectorLiteral(chunk.embedding)}::vector
      )`,
    );

    return this.client.$executeRaw`
      INSERT INTO knowledge_chunks (source_id, hotel_id, chunk_index, content, embedding)
      VALUES ${Prisma.join(values)}
    `;
  }

  /**
   * Activates a fully-written source and retires every other version of the
   * same external key in one transaction, so retrieval switches atomically.
   *
   * Versions can finish out of order (a big document edited twice in quick
   * succession). A version never replaces a newer one that is live or still
   * processing: it is deleted instead ('superseded'). A version staff removed
   * or that already failed while this ran is left alone ('gone').
   *
   * Once a version is live, every older version of the key is deleted, with
   * its chunks (cascade) and its finished or queued jobs: only the live
   * version, and any newer one still on its way, stays in the database.
   * `staleFiles` lists the deleted versions' uploaded files that no remaining
   * version uses (an edited document keeps its original file), for the caller
   * to remove from storage once the transaction has committed.
   */
  async promoteSource(input: {
    hotelId: string;
    externalKey: string;
    sourceId: string;
  }): Promise<{ outcome: 'active' | 'superseded' | 'gone'; staleFiles: string[] }> {
    return this.client.$transaction(async (tx) => {
      const self = await tx.knowledgeSource.findUnique({ where: { id: input.sourceId } });
      if (!self || self.status !== 'processing') return { outcome: 'gone', staleFiles: [] };

      const newer = await tx.knowledgeSource.findFirst({
        where: {
          hotelId: input.hotelId,
          externalKey: input.externalKey,
          version: { gt: self.version },
          status: { in: ['processing', 'active'] },
        },
        select: { id: true },
      });
      const outdated = newer
        ? [self]
        : await tx.knowledgeSource.findMany({
            where: {
              hotelId: input.hotelId,
              externalKey: input.externalKey,
              version: { lt: self.version },
            },
          });

      if (!newer) {
        await tx.knowledgeSource.update({
          where: { id: input.sourceId },
          data: { active: true, status: 'active', failureReason: null },
        });
      }

      if (!outdated.length) return { outcome: 'active', staleFiles: [] };
      const ids = outdated.map((source) => source.id);
      // A running job keeps its row so the worker can close it; its version
      // is gone, so processing it ends as 'gone'.
      await tx.knowledgeIngestionJob.deleteMany({
        where: { sourceId: { in: ids }, status: { not: 'running' } },
      });
      await tx.knowledgeSource.deleteMany({ where: { id: { in: ids } } });

      const kept = await tx.knowledgeSource.findMany({
        where: { hotelId: input.hotelId, externalKey: input.externalKey },
        select: { metadata: true },
      });
      const inUse = new Set(kept.map((source) => storageKeyOf(source.metadata)));
      const staleFiles = [
        ...new Set(
          outdated
            .map((source) => storageKeyOf(source.metadata))
            .filter((key): key is string => key !== null && !inUse.has(key)),
        ),
      ];
      return { outcome: newer ? 'superseded' : 'active', staleFiles };
    });
  }

  async deactivateSource(hotelId: string, externalKey: string): Promise<number> {
    const sources = await this.client.knowledgeSource.findMany({
      where: { hotelId, externalKey },
      select: { id: true },
    });
    if (!sources.length) return 0;

    const ids = sources.map((source) => source.id);
    return this.client.$transaction(async (tx) => {
      await tx.knowledgeSource.updateMany({
        where: { id: { in: ids } },
        data: { active: false, status: 'removed' },
      });
      await tx.knowledgeChunk.updateMany({
        where: { sourceId: { in: ids } },
        data: { active: false },
      });
      // A queued version must not come back to life after the delete.
      await tx.knowledgeIngestionJob.updateMany({
        where: { sourceId: { in: ids }, status: { in: ['pending', 'running'] } },
        data: { status: 'failed', lastError: 'source removed' },
      });
      return ids.length;
    });
  }

  async countChunks(hotelId: string): Promise<number> {
    const rows = await this.client.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS count
      FROM knowledge_chunks c
      JOIN knowledge_sources s ON s.id = c.source_id
      WHERE c.hotel_id = ${hotelId} AND c.active AND s.active
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async countSourceChunks(sourceId: string): Promise<number> {
    return this.client.knowledgeChunk.count({ where: { sourceId, active: true } });
  }

  // ── Retrieval ───────────────────────────────────────────────────────

  /** Installed pgvector version, read once per process; null when unknown. */
  pgvectorVersion(): Promise<string | null> {
    this.vectorVersion ??= this.client.$queryRaw<Array<{ version: string }>>`
        SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'
      `
      .then((rows) => rows[0]?.version ?? null)
      .catch(() => {
        // Retry the lookup next time rather than caching a transient failure.
        this.vectorVersion = null;
        return null;
      });
    return this.vectorVersion;
  }

  /**
   * Nearest chunks for one hotel.
   *
   * The HNSW index covers every hotel, and the `hotel_id` filter is applied to
   * what the index returns. With plain HNSW only `ef_search` (default 40)
   * neighbours come back before filtering, so a hotel whose chunks are not
   * among the global nearest gets too few results, or none. pgvector 0.8+
   * keeps scanning until the filtered LIMIT is met (iterative scan); older
   * versions get a wider ef_search instead. Settings are `SET LOCAL`, so they
   * never leak to other queries on a pooled connection.
   *
   * Only chunks embedded with `model` are compared: vectors from different
   * models are not comparable even when the dimensions match.
   */
  async searchVector(
    hotelId: string,
    embedding: number[],
    limit: number,
    model: string,
  ): Promise<RetrievedChunk[]> {
    const vector = toVectorLiteral(embedding);
    const plan = vectorScanPlan(await this.pgvectorVersion(), limit);

    return this.client.$transaction(async (tx) => {
      for (const statement of plan.settings) await tx.$executeRawUnsafe(statement);
      // MATERIALIZED keeps the index scan intact; relaxed_order can return
      // rows slightly out of order, so the outer query sorts them again.
      return tx.$queryRaw<RetrievedChunk[]>`
        WITH nearest AS MATERIALIZED (
          SELECT
            c.id, c.source_id, s.title, s.type, c.chunk_index, c.content,
            c.embedding <=> ${vector}::vector AS distance
          FROM knowledge_chunks c
          JOIN knowledge_sources s ON s.id = c.source_id
          WHERE c.hotel_id = ${hotelId}
            AND c.active
            AND s.active
            AND c.embedding IS NOT NULL
            AND s.metadata->>'embeddingModel' = ${model}
          ORDER BY distance
          LIMIT ${limit}
        )
        SELECT
          id::text           AS id,
          source_id::text    AS "sourceId",
          title              AS "sourceTitle",
          type               AS "sourceType",
          chunk_index::int   AS "chunkIndex",
          content,
          (1 - distance)::float8 AS score
        FROM nearest
        ORDER BY distance, id
      `;
    });
  }

  /** Live sources embedded with a different model than the one in use. */
  async countModelMismatch(hotelId: string, model: string): Promise<number> {
    const rows = await this.client.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS count
      FROM knowledge_sources
      WHERE hotel_id = ${hotelId}
        AND active
        AND COALESCE(metadata->>'embeddingModel', '') <> ${model}
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async searchFullText(hotelId: string, query: string, limit: number): Promise<RetrievedChunk[]> {
    return this.client.$queryRaw<RetrievedChunk[]>`
      WITH q AS (SELECT websearch_to_tsquery('english', ${query}) AS tsq)
      SELECT
        c.id::text          AS id,
        c.source_id::text   AS "sourceId",
        s.title             AS "sourceTitle",
        s.type              AS "sourceType",
        c.chunk_index::int  AS "chunkIndex",
        c.content           AS content,
        ts_rank_cd(c.content_tsv, q.tsq)::float8 AS score
      FROM knowledge_chunks c
      JOIN knowledge_sources s ON s.id = c.source_id
      CROSS JOIN q
      WHERE c.hotel_id = ${hotelId}
        AND c.active
        AND s.active
        AND c.content_tsv @@ q.tsq
      ORDER BY score DESC
      LIMIT ${limit}
    `;
  }

  /**
   * Trigram fallback for typos and partial words ("resturant", "airprt").
   * `word_similarity` compares one term against the best-matching window of the
   * chunk, which suits long chunks far better than whole-text similarity. The
   * query is split into terms so a typed word still matches even if the rest of
   * the sentence does not.
   *
   * At pilot scale this is a sequential scan by design; the GIN trigram index
   * exists for the `%` operator if the corpus grows.
   */
  async searchTrigram(hotelId: string, terms: string[], limit: number): Promise<RetrievedChunk[]> {
    if (!terms.length) return [];

    const termList = Prisma.join(terms.slice(0, 12).map((term) => Prisma.sql`${term}`));

    return this.client.$queryRaw<RetrievedChunk[]>`
      WITH terms AS (SELECT unnest(ARRAY[${termList}]::text[]) AS term)
      SELECT
        c.id::text          AS id,
        c.source_id::text   AS "sourceId",
        s.title             AS "sourceTitle",
        s.type              AS "sourceType",
        c.chunk_index::int  AS "chunkIndex",
        c.content           AS content,
        matches.score::float8 AS score
      FROM knowledge_chunks c
      JOIN knowledge_sources s ON s.id = c.source_id
      CROSS JOIN LATERAL (
        SELECT MAX(word_similarity(t.term, c.content)) AS score FROM terms t
      ) matches
      WHERE c.hotel_id = ${hotelId}
        AND c.active
        AND s.active
        AND matches.score > 0.5
      ORDER BY matches.score DESC
      LIMIT ${limit}
    `;
  }

  /** Embeddings for the fused candidate set, needed by MMR. */
  async embeddingsFor(ids: string[]): Promise<Map<string, number[]>> {
    if (!ids.length) return new Map();

    const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
    const rows = await this.client.$queryRaw<Array<{ id: string; embedding: string }>>`
      SELECT id::text AS id, embedding::text AS embedding
      FROM knowledge_chunks
      WHERE id IN (${idList}) AND embedding IS NOT NULL
    `;

    return new Map(rows.map((row) => [row.id, parseVectorLiteral(row.embedding)]));
  }

  // ── Overrides ───────────────────────────────────────────────────────

  listActiveOverrides(hotelId: string, limit = 3) {
    const now = new Date();
    return this.client.knowledgeOverride.findMany({
      where: {
        hotelId,
        active: true,
        AND: [
          { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
          { OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  // ── Overrides ───────────────────────────────────────────────────────

  createOverride(input: {
    hotelId: string;
    title: string;
    body: string;
    effectiveFrom?: Date | null;
    effectiveTo?: Date | null;
  }) {
    return this.client.knowledgeOverride.create({
      data: {
        hotelId: input.hotelId,
        title: input.title,
        body: input.body,
        effectiveFrom: input.effectiveFrom ?? null,
        effectiveTo: input.effectiveTo ?? null,
      },
    });
  }

  /** Live versions, for one hotel or all of them (reindexing). */
  listLiveSources(hotelId?: string) {
    return this.client.knowledgeSource.findMany({
      where: { active: true, status: 'active', ...(hotelId ? { hotelId } : {}) },
      orderBy: [{ hotelId: 'asc' }, { externalKey: 'asc' }],
    });
  }

  listOverrides(hotelId: string) {
    return this.client.knowledgeOverride.findMany({
      where: { hotelId },
      orderBy: { createdAt: 'desc' },
    });
  }

  findOverride(hotelId: string, id: string) {
    return this.client.knowledgeOverride.findFirst({ where: { id, hotelId } });
  }

  updateOverride(
    id: string,
    data: {
      title?: string;
      body?: string;
      effectiveFrom?: Date | null;
      effectiveTo?: Date | null;
      active?: boolean;
    },
  ) {
    return this.client.knowledgeOverride.update({ where: { id }, data });
  }

  async deleteOverride(hotelId: string, id: string): Promise<number> {
    const result = await this.client.knowledgeOverride.deleteMany({ where: { id, hotelId } });
    return result.count;
  }

  /** Notices live now or scheduled to start: the ones that count toward the limit. */
  countOpenOverrides(hotelId: string, exceptId?: string): Promise<number> {
    return this.client.knowledgeOverride.count({
      where: {
        hotelId,
        active: true,
        ...(exceptId ? { id: { not: exceptId } } : {}),
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
      },
    });
  }

  async deleteOverrides(hotelId: string): Promise<number> {
    const result = await this.client.knowledgeOverride.deleteMany({ where: { hotelId } });
    return result.count;
  }

  // ── Maintenance and teardown ────────────────────────────────────────

  /** Removes a source that failed halfway through ingestion (cascades chunks). */
  async discardSource(sourceId: string): Promise<void> {
    await this.client.knowledgeSource.delete({ where: { id: sourceId } }).catch(() => undefined);
  }

  /** Test/teardown helper: removes every KB row for a hotel. */
  async deleteHotelData(hotelId: string): Promise<void> {
    await this.client.knowledgeIngestionJob.deleteMany({ where: { hotelId } });
    await this.client.knowledgeAnswerCache.deleteMany({ where: { hotelId } });
    await this.client.knowledgeOverride.deleteMany({ where: { hotelId } });
    await this.client.knowledgeSource.deleteMany({ where: { hotelId } });
  }
}

/** Where a version's uploaded file is stored, or null for written text. */
function storageKeyOf(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const file = (metadata as Record<string, unknown>).file;
  if (!file || typeof file !== 'object' || Array.isArray(file)) return null;
  const key = (file as Record<string, unknown>).storageKey;
  return typeof key === 'string' && key ? key : null;
}
