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

@Injectable()
export class KnowledgeRepository {
  private readonly client = kbClient;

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
        metadata: input.metadata,
      },
    });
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
   */
  async promoteSource(input: {
    hotelId: string;
    externalKey: string;
    sourceId: string;
  }): Promise<void> {
    await this.client.$transaction(async (tx) => {
      const previous = await tx.knowledgeSource.findMany({
        where: {
          hotelId: input.hotelId,
          externalKey: input.externalKey,
          id: { not: input.sourceId },
        },
        select: { id: true },
      });

      await tx.knowledgeSource.update({
        where: { id: input.sourceId },
        data: { active: true },
      });

      if (previous.length) {
        const ids = previous.map((source) => source.id);
        await tx.knowledgeSource.updateMany({
          where: { id: { in: ids } },
          data: { active: false },
        });
        await tx.knowledgeChunk.updateMany({
          where: { sourceId: { in: ids } },
          data: { active: false },
        });
      }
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
      await tx.knowledgeSource.updateMany({ where: { id: { in: ids } }, data: { active: false } });
      await tx.knowledgeChunk.updateMany({
        where: { sourceId: { in: ids } },
        data: { active: false },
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

  async searchVector(
    hotelId: string,
    embedding: number[],
    limit: number,
  ): Promise<RetrievedChunk[]> {
    const vector = toVectorLiteral(embedding);
    return this.client.$queryRaw<RetrievedChunk[]>`
      SELECT
        c.id::text                AS id,
        c.source_id::text         AS "sourceId",
        s.title                   AS "sourceTitle",
        s.type                    AS "sourceType",
        c.chunk_index::int        AS "chunkIndex",
        c.content                 AS content,
        (1 - (c.embedding <=> ${vector}::vector))::float8 AS score
      FROM knowledge_chunks c
      JOIN knowledge_sources s ON s.id = c.source_id
      WHERE c.hotel_id = ${hotelId}
        AND c.active
        AND s.active
        AND c.embedding IS NOT NULL
      ORDER BY c.embedding <=> ${vector}::vector
      LIMIT ${limit}
    `;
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
    await this.client.knowledgeOverride.deleteMany({ where: { hotelId } });
    await this.client.knowledgeSource.deleteMany({ where: { hotelId } });
  }
}
