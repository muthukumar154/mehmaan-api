import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaClient } from '../../src/generated/prisma-kb';

/**
 * Applies the guarded DDL under prisma/kb/sql in filename order.
 *
 * Uses the direct/session connection because transaction-mode pooling (6543)
 * cannot run multi-statement DDL, and pgvector/HNSW statements need a stable
 * session.
 *
 *   pnpm kb:apply-schema            # all files, in order
 *   pnpm kb:apply-schema 001_init   # one file by prefix
 */

const SQL_DIR = resolve(process.cwd(), 'prisma/kb/sql');

/** Splits SQL on top-level semicolons, respecting quotes, comments and $$ bodies. */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (inLineComment) {
      if (char === '\n') inLineComment = false;
      index += 1;
      continue;
    }

    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (dollarTag) {
      if (sql.startsWith(dollarTag, index)) {
        current += dollarTag;
        index += dollarTag.length;
        dollarTag = null;
        continue;
      }
      current += char;
      index += 1;
      continue;
    }

    if (inSingleQuote) {
      current += char;
      if (char === "'") {
        if (next === "'") {
          current += next;
          index += 2;
          continue;
        }
        inSingleQuote = false;
      }
      index += 1;
      continue;
    }

    if (char === '-' && next === '-') {
      inLineComment = true;
      index += 2;
      continue;
    }

    if (char === '/' && next === '*') {
      inBlockComment = true;
      index += 2;
      continue;
    }

    if (char === "'") {
      inSingleQuote = true;
      current += char;
      index += 1;
      continue;
    }

    if (char === '$') {
      const match = /^\$[A-Za-z_]*\$/.exec(sql.slice(index));
      if (match) {
        dollarTag = match[0];
        current += dollarTag;
        index += dollarTag.length;
        continue;
      }
    }

    if (char === ';') {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = '';
      index += 1;
      continue;
    }

    current += char;
    index += 1;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function main(): Promise<void> {
  const url = process.env.KB_DIRECT_URL?.trim() || process.env.KB_DATABASE_URL?.trim();
  if (!url) throw new Error('KB_DIRECT_URL or KB_DATABASE_URL must be set.');

  const prefix = process.argv[2];
  const files = readdirSync(SQL_DIR)
    .filter((name) => name.endsWith('.sql'))
    .filter((name) => !prefix || name.startsWith(prefix))
    .sort();

  if (!files.length) throw new Error(`No SQL file matched "${prefix ?? '*'}" in ${SQL_DIR}`);

  const client = new PrismaClient({ datasources: { db: { url } } });
  let applied = 0;
  let skipped = 0;

  try {
    for (const file of files) {
      const statements = splitStatements(readFileSync(join(SQL_DIR, file), 'utf8'));
      console.log(`\n${file} — ${statements.length} statements`);

      for (const statement of statements) {
        const label = statement.replace(/\s+/g, ' ').slice(0, 90);
        try {
          await client.$executeRawUnsafe(statement);
          applied += 1;
          console.log(`  ✓ ${label}`);
        } catch (error) {
          const message = (error as Error).message;
          // Guarded DDL is re-runnable: an existing object is not a failure.
          if (/already exists|duplicate object/i.test(message)) {
            skipped += 1;
            console.log(`  = ${label} (already exists)`);
            continue;
          }
          throw new Error(`${file}: ${label}\n${message}`);
        }
      }
    }
  } finally {
    await client.$disconnect();
  }

  console.log(`\napplied ${applied}, skipped ${skipped}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error('KB schema apply failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
