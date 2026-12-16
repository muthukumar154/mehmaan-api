import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { lexicalCoverage, stripHeadingPath, tokenise } from '../common/text';
import { EmbeddingsService, EMBEDDING_DIMENSIONS } from '../llm/embeddings.service';
import { observe } from '../observability/tracing';
import { mmrSelect, reciprocalRankFusion, type Fused } from './fusion';
import { KnowledgeRepository, type RetrievedChunk } from './knowledge.repository';

/**
 * Hybrid retrieval.
 *
 * Three independent candidate lists are produced in parallel – cosine over
 * pgvector, English full-text and trigram word similarity – because each fails
 * differently: vectors miss exact names and numbers, FTS misses paraphrases and
 * Hinglish, trigrams catch typos neither handles. RRF fuses by rank, then MMR
 * removes near-duplicate chunks before the reply agent sees them.
 */

export interface SearchOptions {
  limit?: number;
  candidates?: number;
  mmrLambda?: number;
}

export interface RankedChunk extends RetrievedChunk {
  /** RRF score; comparable only within one result set. */
  score: number;
  ranks: Array<number | null>;
}

export interface OverrideSummary {
  id: string;
  title: string;
  body: string;
}

export interface SearchResult {
  chunks: RankedChunk[];
  overrides: OverrideSummary[];
  fingerprint: string;
  embeddingProvider: string;
  degraded: string[];
  timings: { embeddingMs: number; searchMs: number; totalMs: number };
}

const DEFAULT_LIMIT = 8;
const DEFAULT_CANDIDATES = 30;
/** Weight of lexical coverage on top of the fused RRF score. */
const COVERAGE_BOOST = 0.6;

type SearchFn = 'vector' | 'fulltext' | 'trigram';

interface CandidateList {
  source: SearchFn;
  items: RetrievedChunk[];
  error?: string;
}

@Injectable()
export class RetrievalService {
  private readonly logger = new Logger(RetrievalService.name);

  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly embeddings: EmbeddingsService,
  ) {}

  search(hotelId: string, query: string, options: SearchOptions = {}): Promise<SearchResult> {
    return observe('retrieve-knowledge', 'retriever', { input: query }, async (span) => {
      const result = await this.find(hotelId, query, options);
      span.update({
        output: result.chunks.map((chunk) => ({
          source: chunk.sourceTitle,
          content: chunk.content,
          score: Number(chunk.score.toFixed(4)),
          // Position in the vector, full-text and trigram lists.
          ranks: chunk.ranks,
        })),
        metadata: {
          notices: result.overrides.map((override) => override.title),
          degraded: result.degraded,
          timings: result.timings,
        },
        ...(result.degraded.length ? { level: 'WARNING' as const } : {}),
      });
      return result;
    });
  }

  private async find(
    hotelId: string,
    query: string,
    options: SearchOptions,
  ): Promise<SearchResult> {
    const trimmed = query.trim();
    if (trimmed.length < 2) throw new ServiceUnavailableException('Query is too short.');

    const limit = clamp(options.limit ?? DEFAULT_LIMIT, 1, 25);
    const candidates = clamp(options.candidates ?? DEFAULT_CANDIDATES, limit, 100);
    const lambda = options.mmrLambda ?? 0.7;

    const started = performance.now();
    const degraded: string[] = [];

    let queryVector: number[] | null = null;
    const embedStarted = performance.now();
    try {
      queryVector = await this.embeddings.embedQuery(trimmed);
    } catch (error) {
      degraded.push('embeddings_unavailable');
      this.logger.warn(
        `Query embedding failed, falling back to lexical: ${(error as Error).message}`,
      );
    }
    const embeddingMs = Math.round(performance.now() - embedStarted);

    const searchStarted = performance.now();
    const model = this.embeddings.model;
    const mismatch = this.repo.countModelMismatch(hotelId, model).catch(() => 0);
    const jobs: Array<Promise<CandidateList>> = [
      this.runList('vector', () =>
        queryVector
          ? this.repo.searchVector(hotelId, queryVector, candidates, model)
          : Promise.resolve([]),
      ),
      this.runList('fulltext', () => this.repo.searchFullText(hotelId, trimmed, candidates)),
      this.runList('trigram', () =>
        this.repo.searchTrigram(hotelId, tokenise(trimmed), candidates),
      ),
    ];

    const lists = await Promise.all(jobs);

    for (const list of lists) {
      if (list.error) degraded.push(`${list.source}_failed`);
    }
    if (lists.every((list) => list.error)) {
      throw new ServiceUnavailableException('Knowledge base search is unavailable.');
    }

    // Some sources were embedded with another model, so vector search cannot
    // see them; lexical search still can. `pnpm kb:reindex` repairs this.
    if ((await mismatch) > 0) degraded.push('embedding_model_mismatch');

    const fused = applyRelevanceFloor(
      reciprocalRankFusion(
        lists.map((list) => list.items),
        60,
      ),
      this.embeddings.minSimilarity,
    );

    // Restore the strongest lexical signal on top of rank fusion: the chunk
    // that actually contains the words asked should outrank chunks that are
    // merely mediocre everywhere. This also helps real embeddings with names,
    // room types and prices, which semantic models handle poorly.
    const queryTokens = tokenise(trimmed);
    if (queryTokens.length) {
      for (const entry of fused) {
        // Heading paths give every child section the parent's words, which
        // would make "Room service" match a breakfast-time question. Score the
        // body only.
        const coverage = lexicalCoverage(
          queryTokens,
          tokenise(stripHeadingPath(entry.item.content)),
        );
        entry.score *= 1 + COVERAGE_BOOST * coverage;
      }
      fused.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
    }

    const shortlist = fused.slice(0, Math.max(limit * 3, limit));
    const selected = await this.diversify(shortlist, limit, lambda);
    const overrides = await this.repo
      .listActiveOverrides(hotelId)
      .catch(() => [] as Array<{ id: string; title: string; body: string }>);

    const chunks: RankedChunk[] = selected.map((entry) => ({
      ...entry.item,
      score: entry.score,
      ranks: entry.ranks,
    }));

    const fingerprint = createHash('sha256')
      .update(hotelId)
      .update('|')
      .update(this.embeddings.provider)
      .update('|')
      .update(
        chunks
          .map((chunk) => chunk.id)
          .sort()
          .join(','),
      )
      .update('|')
      .update(
        overrides
          .map((override) => override.id)
          .sort()
          .join(','),
      )
      .digest('hex');

    const searchMs = Math.round(performance.now() - searchStarted);

    return {
      chunks,
      overrides: overrides.map((override) => ({
        id: override.id,
        title: override.title,
        body: override.body,
      })),
      fingerprint,
      embeddingProvider: this.embeddings.provider,
      degraded,
      timings: {
        embeddingMs,
        searchMs,
        totalMs: Math.round(performance.now() - started),
      },
    };
  }

  private async runList(
    source: SearchFn,
    run: () => Promise<RetrievedChunk[]>,
  ): Promise<CandidateList> {
    try {
      return { source, items: await run() };
    } catch (error) {
      this.logger.warn(`${source} search failed: ${(error as Error).message}`);
      return { source, items: [], error: (error as Error).message };
    }
  }

  private async diversify(
    shortlist: Fused<RetrievedChunk>[],
    limit: number,
    lambda: number,
  ): Promise<Fused<RetrievedChunk>[]> {
    if (shortlist.length <= limit) return shortlist;

    const embeddings = await this.repo
      .embeddingsFor(shortlist.map((entry) => entry.item.id))
      .catch(() => new Map<string, number[]>());

    // RRF scores are tiny (~0.016–0.05) and not on the cosine scale, so they
    // are normalised once here. MMR then trades λ relevance against
    // (1−λ) redundancy with both terms in 0..1.
    const scores = shortlist.map((entry) => entry.score);
    const maxScore = Math.max(...scores);
    const minScore = Math.min(...scores);
    const range = maxScore - minScore;

    const zero = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const picked = mmrSelect(
      shortlist.map((entry) => ({
        id: entry.item.id,
        embedding: embeddings.get(entry.item.id) ?? zero,
        relevance: range === 0 ? 1 : (entry.score - minScore) / range,
      })),
      limit,
      lambda,
    );

    const byId = new Map(shortlist.map((entry) => [entry.item.id, entry]));
    return picked
      .map((candidate) => byId.get(candidate.id))
      .filter((entry): entry is Fused<RetrievedChunk> => Boolean(entry));
  }
}

/**
 * Drops chunks whose only evidence is a weak vector match.
 *
 * Vector search always returns its LIMIT, however unrelated, so without a
 * floor an off-topic question still hands the reply agent six excerpts to
 * build an answer from. A chunk the full-text or trigram list also found is
 * always kept: that keyword match is real evidence even when the embedding
 * disagrees. Expects lists in the order vector, full-text, trigram, with the
 * vector list's `score` holding cosine similarity. Pure, for the eval.
 */
export function applyRelevanceFloor<T extends { score: number }>(
  fused: Array<Fused<T>>,
  floor: number,
): Array<Fused<T>> {
  if (floor <= 0) return fused;
  return fused.filter((entry) => {
    const [vectorRank, ...lexicalRanks] = entry.ranks;
    if (lexicalRanks.some((rank) => rank !== null)) return true;
    if (vectorRank === null) return true;
    return entry.item.score >= floor;
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Builds the context block for the reply prompt, newest-notice-first and within
 * a character budget. Pure so the formatting can be evaluated without a model.
 */
export function buildContext(
  chunks: RankedChunk[] | RetrievedChunk[],
  overrides: OverrideSummary[] = [],
  maxChars = 6_000,
): { text: string; usedChunkIds: string[] } {
  const lines: string[] = [];
  const usedChunkIds: string[] = [];
  let size = 0;

  if (overrides.length) {
    lines.push('CURRENT HOTEL NOTICES (these override the general knowledge base):');
    for (const override of overrides) {
      const line = `- ${override.title}: ${override.body.trim()}`;
      if (size + line.length > maxChars) break;
      lines.push(line);
      size += line.length + 1;
    }
    lines.push('');
  }

  // Said explicitly so the model reads silence as "not on file", not as an
  // invitation to answer from general knowledge.
  lines.push(chunks.length ? 'KNOWLEDGE BASE EXCERPTS:' : 'KNOWLEDGE BASE EXCERPTS: none matched');
  let position = 0;

  for (const chunk of chunks) {
    position += 1;
    const source = 'sourceTitle' in chunk ? chunk.sourceTitle : 'Knowledge base';
    const block = `[${position}] ${source}\n${chunk.content.trim()}`;
    if (size + block.length > maxChars) break;
    lines.push(block, '');
    usedChunkIds.push(chunk.id);
    size += block.length + 1;
  }

  return { text: lines.join('\n').trim(), usedChunkIds };
}
