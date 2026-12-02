import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { PrismaClient } from '../../src/generated/prisma-kb';

/**
 * Measures round-trip latency for `SELECT 1` against the knowledge base.
 * Used to decide between the transaction pooler (6543), the session pooler
 * (5432) and a direct connection.
 *
 *   KB_URL=<url> pnpm kb:ping
 */

async function main(): Promise<void> {
  const url = process.env.KB_URL?.trim() || process.env.KB_DIRECT_URL?.trim();
  if (!url) throw new Error('Set KB_URL (or KB_DIRECT_URL).');

  const shown = url.replace(/:\/\/[^@]+@/, '://***@');
  console.log(`target: ${shown}`);

  const client = new PrismaClient({ datasources: { db: { url } } });

  try {
    const samples: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      const startedAt = Date.now();
      await client.$queryRaw`SELECT 1`;
      samples.push(Date.now() - startedAt);
    }
    console.log(`samples (ms): ${samples.join(', ')}`);
    const warm = samples.slice(1);
    const average = warm.reduce((sum, value) => sum + value, 0) / warm.length;
    console.log(`first: ${samples[0]}ms  warm avg: ${average.toFixed(1)}ms`);
  } finally {
    await client.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('Ping failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
