import { kbClient } from '../../src/prisma/kb.client';

/**
 * Whether the knowledge-base database has migration 002 (source status, job
 * scheduling, cache decision). DB-backed KB evals skip with this reason
 * instead of failing on a missing column.
 */
export async function kbSchemaMissing(): Promise<string | null> {
  if (!process.env.KB_DATABASE_URL?.trim()) return 'KB_DATABASE_URL is not set';
  const rows = await kbClient.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND ((table_name = 'knowledge_sources' AND column_name = 'status')
        OR (table_name = 'knowledge_ingestion_jobs' AND column_name = 'next_attempt_at')
        OR (table_name = 'knowledge_answer_cache' AND column_name = 'decision'))
  `;
  return Number(rows[0]?.count ?? 0) === 3
    ? null
    : 'KB schema 002 is not applied (run pnpm kb:apply-schema)';
}
