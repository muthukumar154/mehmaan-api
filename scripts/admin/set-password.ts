import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import * as betterAuthCrypto from 'better-auth/crypto';
import { mongoClient } from '../../src/prisma/mongo.client';
import { promptHidden } from './prompt';

// ESLint's resolver can't see this subpath's types; the signature is stable.
const hashPassword = (betterAuthCrypto as { hashPassword: (password: string) => Promise<string> })
  .hashPassword;

/**
 * Sets a new sign-in password for an existing user (e.g. a forgotten seed
 * password). The password is typed at a hidden prompt, never passed as an
 * argument, so it stays out of shell history.
 *
 *   pnpm admin:set-password owner@mehmaan.local
 *
 * Every existing session for the user is signed out.
 */
async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error('Usage: pnpm admin:set-password <email>');

  const user = await mongoClient.user.findUnique({ where: { email } });
  if (!user) throw new Error(`No user with email ${email}.`);

  const password = await promptHidden('New password (input hidden, min 8 characters): ');
  if (password.length < 8) throw new Error('Password must be at least 8 characters.');
  const confirm = await promptHidden('Repeat the new password: ');
  if (confirm !== password) throw new Error('Passwords do not match.');

  // Better Auth's default hasher, so sign-in verifies it unchanged.
  const hash = await hashPassword(password);
  const account = await mongoClient.account.findFirst({
    where: { userId: user.id, providerId: 'credential' },
  });
  if (!account) throw new Error(`${email} has no email/password sign-in to update.`);

  await mongoClient.account.update({ where: { id: account.id }, data: { password: hash } });
  const sessions = await mongoClient.session.deleteMany({ where: { userId: user.id } });
  console.log(`Password updated for ${email}. Signed out ${sessions.count} session(s).`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => mongoClient.$disconnect());
