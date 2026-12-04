import { PrismaClient as MongoPrismaClient } from '../generated/prisma-mongo';

/**
 * One Prisma client per process for the MongoDB app database.
 * Built from `process.env` so Better Auth (which runs outside Nest's DI) can
 * share the exact same connection pool.
 */
const url = process.env.MONGODB_URL?.trim() || 'mongodb://127.0.0.1:27017/mehmaan';

export const mongoClient = new MongoPrismaClient({
  datasources: { db: { url } },
});

/**
 * Database the client was constructed against, name only — never the host or
 * credentials. The eval runner asserts this ends in `_eval`, which fails if the
 * isolation preload ever runs after this module is imported.
 */
export const mongoDatabaseName = (() => {
  const [head] = url.split('?');
  const schemeEnd = head.indexOf('://') + 3;
  const pathStart = head.indexOf('/', schemeEnd);
  return pathStart === -1 ? '(none)' : head.slice(pathStart + 1) || '(none)';
})();

export type { MongoPrismaClient };
