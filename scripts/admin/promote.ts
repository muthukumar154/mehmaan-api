import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { mongoClient } from '../../src/prisma/mongo.client';

/**
 * Grants (or revokes) platform-admin rights on a Better Auth user.
 *
 *   pnpm admin:promote owner@mehmaan.local
 *   pnpm admin:demote owner@mehmaan.local
 *
 * Platform admins bypass hotel scoping. Keep this list short and audited.
 */
async function main(): Promise<void> {
  // `pnpm admin:demote <email>` passes "demote" before the email, so accept it anywhere.
  const args = process.argv.slice(2).map((arg) => arg.trim());
  const mode = args.includes('demote') ? 'demote' : 'promote';
  const email =
    args.find((arg) => arg !== 'demote' && arg !== 'promote') ?? process.env.PROMOTE_EMAIL?.trim();

  if (!email) throw new Error('Usage: pnpm admin:promote <email>  |  pnpm admin:demote <email>');

  await mongoClient.$connect();
  try {
    const user = await mongoClient.user.findUnique({ where: { email } });
    if (!user) throw new Error(`No user with email ${email}.`);

    const role = mode === 'promote' ? 'admin' : 'user';
    await mongoClient.user.update({ where: { id: user.id }, data: { role } });
    console.log(`${mode}d ${email} → user.role=${role}`);
  } finally {
    await mongoClient.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('Promote failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
