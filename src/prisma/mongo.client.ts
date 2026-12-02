import { PrismaClient as MongoPrismaClient } from '../generated/prisma-mongo';

/**
 * One Prisma client per process for the MongoDB app database.
 * Built from `process.env` so Better Auth (which runs outside Nest's DI) can
 * share the exact same connection pool.
 */
export const mongoClient = new MongoPrismaClient({
  datasources: {
    db: {
      url: process.env.MONGODB_URL?.trim() || 'mongodb://127.0.0.1:27017/mehmaan',
    },
  },
});

export type { MongoPrismaClient };
