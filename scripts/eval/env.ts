/**
 * Eval database isolation.
 *
 * Loaded with `-r` before `scripts/eval/run.ts`, so it runs before any Prisma
 * client is constructed. It repoints `MONGODB_URL` at a sibling database
 * (`mehmaan_eval` by default) so the eval suite can create synthetic hotels,
 * conversations and outbox jobs without the running worker ever draining them.
 *
 * Without this, a send job left behind by an eval fails every attempt against a
 * hotel the eval already deleted, and `/api/health` goes `degraded` for reasons
 * that have nothing to do with the product.
 *
 * The knowledge base is *not* isolated: evals write to the same Postgres
 * database but always under their own synthetic `hotelId`, and retrieval is
 * scoped by hotel, so a failed cleanup cannot leak into a real answer.
 */
import * as dotenv from 'dotenv';

dotenv.config();

const DEFAULT_EVAL_DATABASE = 'mehmaan_eval';

/**
 * Replaces the database segment of a Mongo URI without touching anything else.
 *
 * Done textually rather than through `new URL` so credentials, option order and
 * `mongodb+srv` specifics are preserved byte for byte.
 */
export function withDatabase(rawUrl: string, database: string): string {
  const [head, ...rest] = rawUrl.split('?');
  const query = rest.length ? `?${rest.join('?')}` : '';
  const schemeEnd = head.indexOf('://');

  if (schemeEnd === -1) throw new Error('MONGODB_URL is not a mongodb:// or mongodb+srv:// URI');

  const pathStart = head.indexOf('/', schemeEnd + 3);
  const origin = pathStart === -1 ? head : head.slice(0, pathStart);

  return `${origin}/${database}${query}`;
}

/** Database name currently in use, for logs. Never includes credentials. */
export function evalMongoTarget(): string {
  const raw = process.env.MONGODB_URL ?? '';
  const [head] = raw.split('?');
  const schemeEnd = head.indexOf('://');
  const pathStart = head.indexOf('/', schemeEnd + 3);
  const database = pathStart === -1 ? '(none)' : head.slice(pathStart + 1) || '(none)';
  const host =
    schemeEnd === -1
      ? '(unset)'
      : head
          .slice(schemeEnd + 3, pathStart === -1 ? undefined : pathStart)
          .split('@')
          .pop();
  return `${host ?? '(unset)'}/${database}`;
}

function main(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run evals with NODE_ENV=production');
  }

  // Loading .env above makes real keys visible, and the eval cases were written
  // against the deterministic model and embedder. Pin both before any
  // ConfigService or Prisma client exists so a developer's keys can never turn a
  // deterministic assertion into a network call.
  process.env.LLM_PROVIDER = 'fake';
  process.env.EMBEDDING_PROVIDER = 'fake';
  // Synthetic chats must never reach the Langfuse project.
  process.env.LANGFUSE_PUBLIC_KEY = '';
  process.env.LANGFUSE_SECRET_KEY = '';

  const override = process.env.EVAL_MONGODB_URL?.trim();
  if (override) {
    process.env.MONGODB_URL = override;
    return;
  }

  const configured = process.env.MONGODB_URL?.trim();
  if (!configured) {
    throw new Error(
      'MONGODB_URL is not set, so the eval database cannot be derived. Set it or set EVAL_MONGODB_URL.',
    );
  }

  process.env.MONGODB_URL = withDatabase(configured, DEFAULT_EVAL_DATABASE);
}

main();
