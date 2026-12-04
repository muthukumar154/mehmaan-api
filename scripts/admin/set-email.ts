import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { mongoClient } from '../../src/prisma/mongo.client';

/**
 * Changes a user's sign-in email. The password stays the same: Better Auth
 * keys the email/password account by user id, not by email.
 *
 *   pnpm admin:set-email owner@mehmaan.local admin@mehmaan.com
 *
 * Every existing session for the user is signed out.
 */
async function main(): Promise<void> {
  const from = process.argv[2]?.trim().toLowerCase();
  const to = process.argv[3]?.trim().toLowerCase();
  if (!from || !to) throw new Error('Usage: pnpm admin:set-email <current-email> <new-email>');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error(`"${to}" is not a valid email.`);

  const user = await mongoClient.user.findUnique({ where: { email: from } });
  if (!user) throw new Error(`No user with email ${from}.`);
  if (from === to) throw new Error('The new email is the same as the current one.');
  if (await mongoClient.user.findUnique({ where: { email: to } })) {
    throw new Error(`${to} is already used by another account.`);
  }

  await mongoClient.user.update({ where: { id: user.id }, data: { email: to } });
  const sessions = await mongoClient.session.deleteMany({ where: { userId: user.id } });
  console.log(`Email changed: ${from} → ${to}. Signed out ${sessions.count} session(s).`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => mongoClient.$disconnect());
