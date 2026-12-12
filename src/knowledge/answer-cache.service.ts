import {
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma-kb';
import { ConfigService } from '../config/config.service';
import { EmbeddingsService } from '../llm/embeddings.service';
import { kbClient } from '../prisma/kb.client';
import { toVectorLiteral } from './knowledge.repository';

/**
 * Cache of verified knowledge answers.
 *
 * Only replies the Info agent gave on its own, that passed the grounding check,
 * did not hand off and carried no booking are stored (`canStoreAnswer`), and
 * only plain questions that do not continue a booking or a previous topic are
 * served from it (`canServeAnswer`). Everything else always goes to the agents.
 *
 * The fingerprint covers everything a reply depends on besides the question:
 * the hotel's KB version (bumped on every source or notice change), the live
 * notices, the agent's configuration and the channel's limits. When any of
 * them changes, older rows simply stop matching; `purgeHotel` also deletes them
 * on every KB change so they do not linger.
 *
 * `expires_at` is a retention period, not only a serving window: rows hold the
 * guest's question text, so an hourly purge deletes them once expired.
 */

/** Bump to retire every cached answer, e.g. after a prompt change. */
export const ANSWER_CACHE_VERSION = 1;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

export interface CachedAnswer {
  id: string;
  answer: string;
  decision: Record<string, unknown> | null;
  match: 'exact' | 'similar';
  similarity: number;
}

export interface FingerprintInput {
  kbVersion: number;
  overrides: Array<{ id: string; updatedAt?: Date | string | null }>;
  /** Anything in the hotel's agent setup that shapes a reply's wording. */
  agentConfig: unknown;
  maxReplyChars?: number | null;
  supportsInteractive?: boolean;
}

export function answerFingerprint(input: FingerprintInput): string {
  const overrides = [...input.overrides]
    .map((override) => `${override.id}@${toIso(override.updatedAt)}`)
    .sort()
    .join(',');
  return createHash('sha256')
    .update(
      JSON.stringify([
        ANSWER_CACHE_VERSION,
        input.kbVersion,
        overrides,
        stableJson(input.agentConfig),
        input.maxReplyChars ?? null,
        Boolean(input.supportsInteractive),
      ]),
    )
    .digest('hex');
}

/** Lower-case, punctuation-free, single-spaced. Letters (with their combining marks, e.g. Devanagari vowel signs) and digits in any script survive. */
export function normaliseQuestion(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A question carrying an email or a phone-like number is personal: its answer
 * may be too, and the row would hold the guest's details for weeks.
 */
export function hasPersonalData(text: string): boolean {
  return (
    /[^\s@]+@[^\s@]+\.[^\s@]+/.test(text) || /\d[\d\s-]{5,}\d/.test(text.replace(/[()+]/g, ''))
  );
}

export interface ServeCheck {
  orchestrated: boolean;
  bookingForm: boolean;
  bookingStep: boolean;
  catalogueAnswer: boolean;
  followUp: boolean;
  /** A stay or room already in the conversation: the reply would depend on it. */
  bookingInProgress: boolean;
  handoff: boolean;
  question: string;
}

export function canServeAnswer(check: ServeCheck): boolean {
  return (
    check.orchestrated &&
    !check.bookingForm &&
    !check.bookingStep &&
    !check.catalogueAnswer &&
    !check.followUp &&
    !check.bookingInProgress &&
    !check.handoff &&
    normaliseQuestion(check.question).length >= 3 &&
    !hasPersonalData(check.question)
  );
}

export interface StoreCheck extends ServeCheck {
  route: { primary: string; secondary: string | null } | null;
  verification: { ran: boolean; skipped: string | null; unsupported: string[] } | null;
  degraded: string[];
  needsHuman: boolean;
  inquiryAction: string | null;
  quoteShown: boolean;
  bookingCaptured: boolean;
  formLink: boolean;
  matchedChunks: number;
  guardFlags: string[];
}

export function canStoreAnswer(check: StoreCheck): boolean {
  if (!canServeAnswer(check)) return false;
  if (!check.route || check.route.primary !== 'info' || check.route.secondary) return false;
  const verification = check.verification;
  if (!verification) return false;
  // A verifier error is reported as "ran" with nothing unsupported, so the
  // degraded flag is the only sign it never actually checked.
  const verified =
    (verification.ran &&
      verification.unsupported.length === 0 &&
      !check.degraded.includes('verifier_failed')) ||
    verification.skipped === 'grounded';
  return (
    verified &&
    !check.needsHuman &&
    !check.inquiryAction &&
    !check.quoteShown &&
    !check.bookingCaptured &&
    !check.formLink &&
    check.matchedChunks > 0 &&
    check.guardFlags.length === 0
  );
}

@Injectable()
export class AnswerCacheService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AnswerCacheService.name);
  private readonly client = kbClient;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly embeddings: EmbeddingsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  get enabled(): boolean {
    return this.config?.kbAnswerCacheEnabled ?? true;
  }

  private get threshold(): number {
    return this.config?.kbCacheSimilarity ?? 0.92;
  }

  private get ttlDays(): number {
    return this.config?.kbCacheTtlDays ?? 14;
  }

  onApplicationBootstrap(): void {
    // Retention runs even with serving disabled: rows written earlier must
    // still be deleted on time.
    this.timer = setInterval(
      () => void this.purgeExpired().catch(() => undefined),
      PURGE_INTERVAL_MS,
    );
    this.timer.unref();
    void this.purgeExpired().catch(() => undefined);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  queryHash(hotelId: string, language: string, question: string): string {
    return createHash('sha256')
      .update(`${hotelId}\n${language}\n${normaliseQuestion(question)}`)
      .digest('hex');
  }

  /** Exact match first; then the nearest cached question above the threshold. Never throws. */
  async lookup(input: {
    hotelId: string;
    language: string;
    question: string;
    fingerprint: string;
  }): Promise<CachedAnswer | null> {
    if (!this.enabled) return null;
    try {
      const hash = this.queryHash(input.hotelId, input.language, input.question);
      // Expiry is compared on the database clock everywhere (lookup, store,
      // purge), so app servers with a skewed clock agree on what has expired.
      const [exact] = await this.client.$queryRaw<
        Array<{ id: string; answer: string; decision: unknown }>
      >`
        SELECT id::text AS id, answer, decision
        FROM knowledge_answer_cache
        WHERE hotel_id = ${input.hotelId}
          AND query_hash = ${hash}
          AND context_fingerprint = ${input.fingerprint}
          AND expires_at > now()
        LIMIT 1
      `;
      if (exact) {
        void this.markHit(exact.id);
        return {
          id: exact.id,
          answer: exact.answer,
          decision: asRecord(exact.decision),
          match: 'exact',
          similarity: 1,
        };
      }

      const vector = toVectorLiteral(await this.embeddings.embedQuery(input.question));
      const rows = await this.client.$queryRaw<
        Array<{ id: string; answer: string; decision: unknown; similarity: number }>
      >`
        SELECT id::text AS id, answer, decision,
               (1 - (embedding <=> ${vector}::vector))::float8 AS similarity
        FROM knowledge_answer_cache
        WHERE hotel_id = ${input.hotelId}
          AND language = ${input.language}
          AND context_fingerprint = ${input.fingerprint}
          AND expires_at > now()
          AND embedding IS NOT NULL
        ORDER BY embedding <=> ${vector}::vector
        LIMIT 1
      `;
      const best = rows[0];
      if (!best || best.similarity < this.threshold) return null;
      void this.markHit(best.id);
      return {
        id: best.id,
        answer: best.answer,
        decision: asRecord(best.decision),
        match: 'similar',
        similarity: best.similarity,
      };
    } catch (error) {
      this.logger.warn(`Answer cache lookup failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** Never throws: a failed write only costs a future cache hit. */
  async store(input: {
    hotelId: string;
    language: string;
    question: string;
    fingerprint: string;
    answer: string;
    decision: Record<string, unknown>;
  }): Promise<void> {
    if (!this.enabled) return;
    try {
      const hash = this.queryHash(input.hotelId, input.language, input.question);
      const vector = toVectorLiteral(await this.embeddings.embedQuery(input.question));
      await this.client.$executeRaw`
        INSERT INTO knowledge_answer_cache
          (hotel_id, language, query_hash, normalized_question, embedding, answer, decision,
           context_fingerprint, expires_at)
        VALUES (${input.hotelId}, ${input.language}, ${hash},
                ${normaliseQuestion(input.question)}, ${vector}::vector, ${input.answer},
                ${JSON.stringify(input.decision)}::jsonb, ${input.fingerprint},
                now() + (${this.ttlDays}::int * interval '1 day'))
        ON CONFLICT (hotel_id, query_hash, context_fingerprint)
        DO UPDATE SET answer = EXCLUDED.answer, decision = EXCLUDED.decision,
                      embedding = EXCLUDED.embedding, expires_at = EXCLUDED.expires_at
      `;
    } catch (error) {
      this.logger.warn(`Answer cache store failed: ${(error as Error).message}`);
    }
  }

  async purgeHotel(hotelId: string): Promise<number> {
    const result = await this.client.knowledgeAnswerCache.deleteMany({ where: { hotelId } });
    return result.count;
  }

  /**
   * Deletes rows whose retention ended. `lte` is the exact complement of the
   * lookups' `gt`, so every row is either servable or deletable: none can sit
   * on the boundary forever.
   */
  async purgeExpired(): Promise<number> {
    const count = await this.client.$executeRaw`
      DELETE FROM knowledge_answer_cache WHERE expires_at <= now()
    `;
    if (count) this.logger.log(`Purged ${count} expired cached answers.`);
    return count;
  }

  private async markHit(id: string): Promise<void> {
    await this.client
      .$executeRaw(
        Prisma.sql`UPDATE knowledge_answer_cache SET hits = hits + 1 WHERE id = ${id}::uuid`,
      )
      .catch(() => undefined);
  }
}

function toIso(value: Date | string | null | undefined): string {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : String(value);
}

/** JSON with sorted keys, so the same config always hashes the same. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
