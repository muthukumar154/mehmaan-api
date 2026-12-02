import { PrismaClient as KbPrismaClient } from '../generated/prisma-kb';

/**
 * Prisma client for the Supabase Postgres knowledge base.
 * Vector columns are `Unsupported` in the Prisma schema, so retrieval uses
 * raw SQL; this client handles sources, overrides, cache rows and jobs.
 */
export const kbClient = new KbPrismaClient({
  datasources: {
    db: {
      url:
        process.env.KB_DATABASE_URL?.trim() ||
        'postgresql://postgres:postgres@127.0.0.1:5432/mehmaan',
    },
  },
});

export type { KbPrismaClient };
