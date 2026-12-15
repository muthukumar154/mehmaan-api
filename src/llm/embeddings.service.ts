import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { tokenise } from '../common/text';
import { ConfigService } from '../config/config.service';
import { observe } from '../observability/tracing';
import { fetchJson, withRetry } from './resilience';

/**
 * Embeddings for the knowledge base.
 *
 * The dimension is fixed at 1536 because `knowledge_chunks.embedding` is
 * `vector(1536)` in the DDL. Changing to a model with a different dimension
 * requires a schema change and a full re-index, not just an env edit.
 *
 * `EMBEDDING_PROVIDER=fake` is a deterministic hashing embedder: identical text
 * always produces the same unit vector, so ingestion, retrieval and the eval
 * suite can run end-to-end without an API key. It matches words, word pairs and
 * character 4-grams within each word, which makes it tolerant of typos and
 * plurals but blind to synonyms. It must never serve real guests.
 */

export const EMBEDDING_DIMENSIONS = 1536;
export const FAKE_EMBEDDING_MODEL = 'fake-hashing-v2';

const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
const BATCH_SIZE = 64;
const CACHE_LIMIT = 1_000;

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function normaliseVector(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    const empty = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    empty[0] = 1;
    return empty;
  }
  return vector.map((value) => value / norm);
}

/** Deterministic lexical embedding, used in development and evals. */
export function fakeEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenise(text);

  const add = (term: string, weight: number): void => {
    const index = fnv1a(term) % EMBEDDING_DIMENSIONS;
    const sign = (fnv1a(`#${term}`) & 1) === 0 ? 1 : -1;
    vector[index] += sign * weight;
  };

  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const [token, count] of counts) add(token, 1 + Math.log(count));

  // Phrases ("airport transfer") and character 4-grams ("restaur" vs
  // "resturant") both contribute; without n-grams a typo scores as noise.
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    add(`${tokens[index]}_${tokens[index + 1]}`, 0.4);
  }

  for (const token of counts.keys()) {
    if (token.length < 3) continue;
    const padded = `#${token}#`;
    for (let index = 0; index + 4 <= padded.length; index += 1) {
      add(padded.slice(index, index + 4), 0.5);
    }
  }

  return normaliseVector(vector);
}

interface OpenAiEmbeddingResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
  usage?: { prompt_tokens?: number };
  error?: { message?: string };
}

@Injectable()
export class EmbeddingsService {
  private readonly logger = new Logger(EmbeddingsService.name);
  private readonly cache = new Map<string, number[]>();
  private resolved: 'openai' | 'fake' | null = null;

  constructor(private readonly config: ConfigService) {}

  get provider(): 'openai' | 'fake' {
    if (this.resolved) return this.resolved;

    const configured = this.config.embeddingProvider;
    const apiKey = this.config.openAiApiKey;

    if (configured === 'openai' || (configured === 'auto' && apiKey)) {
      if (!apiKey) {
        throw new Error('EMBEDDING_PROVIDER=openai but OPENAI_API_KEY is not set.');
      }
      this.resolved = 'openai';
      return this.resolved;
    }

    if (this.config.isProduction) {
      throw new Error(
        'Embeddings cannot use the deterministic fallback in production. Set OPENAI_API_KEY.',
      );
    }

    if (configured === 'fake') {
      this.logger.log('EMBEDDING_PROVIDER=fake — using deterministic fake embeddings.');
    } else {
      this.logger.warn(
        'OPENAI_API_KEY is not set — using deterministic fake embeddings (lexical only).',
      );
    }
    this.resolved = 'fake';
    return this.resolved;
  }

  get model(): string {
    return this.provider === 'fake' ? FAKE_EMBEDDING_MODEL : this.config.embeddingModel;
  }

  /**
   * Cosine below which a vector-only match is treated as unrelated. The value
   * depends on the model's similarity scale, so it lives with the embedder:
   * the deterministic dev embedder gets no floor.
   */
  get minSimilarity(): number {
    if (this.provider === 'fake') return this.config.kbMinSimilarity ?? 0;
    return this.config.kbMinSimilarity ?? 0.25;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const clean = texts.map((text) => text.trim());
    if (clean.length === 0) return [];
    if (clean.some((text) => !text)) throw new Error('Cannot embed empty text.');

    const results: number[][] = new Array<number[]>(clean.length);

    for (let start = 0; start < clean.length; start += BATCH_SIZE) {
      const batch = clean.slice(start, start + BATCH_SIZE);
      const vectors = await this.embedBatch(batch);
      vectors.forEach((vector, index) => {
        results[start + index] = vector;
      });
    }

    return results;
  }

  async embedQuery(text: string): Promise<number[]> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Cannot embed an empty query.');
    const [vector] = await this.embedDocuments([trimmed]);
    return vector;
  }

  private async embedBatch(texts: string[]): Promise<number[][]> {
    const provider = this.provider;
    const model = this.model;

    const missing = texts.filter((text) => !this.cache.has(this.cacheKey(provider, model, text)));
    if (missing.length) {
      const fresh =
        provider === 'fake'
          ? missing.map((text) => fakeEmbedding(text))
          : await this.callOpenAi(missing);

      missing.forEach((text, index) => {
        this.remember(this.cacheKey(provider, model, text), fresh[index]);
      });
    }

    return texts.map((text) => this.cache.get(this.cacheKey(provider, model, text)) as number[]);
  }

  private callOpenAi(texts: string[]): Promise<number[][]> {
    return observe(
      'embed-text',
      'embedding',
      { input: texts, model: this.config.embeddingModel },
      async (embedding) => {
        const { vectors, tokens } = await this.requestOpenAi(texts);
        // The vectors are large and unreadable; the size is enough.
        embedding.update({
          output: { vectors: vectors.length, dimensions: EMBEDDING_DIMENSIONS },
          usageDetails: { input: tokens },
        });
        return vectors;
      },
    );
  }

  private async requestOpenAi(texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
    const apiKey = this.config.openAiApiKey;
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set.');

    const payload = await withRetry(
      () =>
        fetchJson<OpenAiEmbeddingResponse>(
          OPENAI_EMBEDDINGS_URL,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: this.config.embeddingModel,
              input: texts,
              dimensions: EMBEDDING_DIMENSIONS,
              encoding_format: 'float',
            }),
          },
          30_000,
        ),
      { attempts: 3, onRetry: (error, attempt) => this.warnRetry(error, attempt) },
    );

    if (payload.error?.message) throw new Error(`OpenAI embeddings: ${payload.error.message}`);

    const rows = payload.data ?? [];
    if (rows.length !== texts.length) {
      throw new Error(`OpenAI returned ${rows.length} embeddings for ${texts.length} inputs.`);
    }

    const ordered = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = ordered.map((row, index) => {
      const embedding = row.embedding ?? [];
      if (embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Embedding ${index} has ${embedding.length} dimensions, expected ${EMBEDDING_DIMENSIONS}.`,
        );
      }
      return embedding;
    });
    return { vectors, tokens: payload.usage?.prompt_tokens ?? 0 };
  }

  private warnRetry(error: unknown, attempt: number): void {
    this.logger.warn(`Embedding attempt ${attempt} failed, retrying: ${(error as Error).message}`);
  }

  private cacheKey(provider: string, model: string, text: string): string {
    return `${provider}:${model}:${createHash('sha256').update(text).digest('hex')}`;
  }

  private remember(key: string, vector: number[]): void {
    if (this.cache.size >= CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(key, vector);
  }
}
