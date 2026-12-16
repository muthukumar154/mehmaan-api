/**
 * Brings the isolated eval database up to the same shape as the app database:
 * collections, declarative indexes and the indexes Prisma cannot express
 * (TTL, nested fields, the partial unique index on client message ids).
 *
 * Run once per cluster, and again whenever the Mongo schema changes:
 *
 *   pnpm eval:db:sync
 */
import { spawnSync } from 'node:child_process';

// Import side effect: loads .env and repoints MONGODB_URL at the eval database
// before any Prisma client or child process reads it. Without this, `db push`
// and the raw-index script would target the real app database.
import './env';
import { evalMongoTarget } from './env';

function run(command: string): void {
  const result = spawnSync(command, { stdio: 'inherit', env: process.env, shell: true });
  if (result.status !== 0) {
    console.error(`\nCommand failed: ${command}`);
    process.exit(result.status ?? 1);
  }
}

console.log(`eval database: ${evalMongoTarget()}\n`);

run('prisma db push --schema prisma/mongo/schema.prisma --skip-generate');
run('ts-node -r tsconfig-paths/register scripts/db/mongo-indexes.ts');
