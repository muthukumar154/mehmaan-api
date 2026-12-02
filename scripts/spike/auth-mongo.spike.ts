import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

/**
 * Phase 0 gate: prove Better Auth works on MongoDB through the Prisma adapter.
 *
 * Verifies, against a real mongod:
 *   1. email/password sign-up writes a User via the Prisma Mongo adapter
 *   2. the same row is readable back through Prisma (string `_id`, no ObjectId cast)
 *   3. sign-in returns a session, and getSession resolves it
 *   4. an organization + member can be attached to that user
 *
 * Runs against a single-node replica set because Prisma's MongoDB connector
 * always issues writes inside a transaction (P2031 on a standalone mongod).
 * Atlas is a replica set, so this mirrors production.
 *
 * Run with: pnpm spike:auth-mongo
 */

const PASSWORD = 'Spike-Passw0rd!123';

async function main(): Promise<void> {
  const mongod = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: 'mehmaan_spike' },
  });
  const uri = mongod.getUri('mehmaan_spike');

  process.env.MONGODB_URL = uri;
  process.env.BETTER_AUTH_SECRET = 'spike-only-secret-not-for-production';
  process.env.BETTER_AUTH_URL = 'http://localhost:3100';

  const { mongoClient } = await import('../../src/prisma/mongo.client');
  const { auth } = await import('../../src/auth/auth');

  const checks: Array<[string, () => Promise<void> | void]> = [];
  const results: Array<{ name: string; ok: boolean; error?: string }> = [];

  try {
    await mongoClient.$connect();
    await mongoClient.$runCommandRaw({ ping: 1 });

    const email = `spike-${Date.now()}@example.com`;
    let userId = '';

    checks.push([
      'sign-up creates a user',
      async () => {
        const result = await auth.api.signUpEmail({
          body: { email, password: PASSWORD, name: 'Spike Owner' },
        });
        if (!result?.user?.id) throw new Error(`no user returned: ${JSON.stringify(result)}`);
        userId = result.user.id;
      },
    ]);

    checks.push([
      'user is readable through Prisma',
      async () => {
        const stored = await mongoClient.user.findUnique({ where: { email } });
        if (!stored) throw new Error('user not found in mongo');
        if (stored.id !== userId) throw new Error(`id mismatch: ${stored.id} !== ${userId}`);
        if (!/^[a-f0-9]{32}$/.test(stored.id)) {
          throw new Error(`unexpected id format (ObjectId leak?): ${stored.id}`);
        }
      },
    ]);

    checks.push([
      'sign-in returns a session and getSession resolves it',
      async () => {
        const signedIn = await auth.api.signInEmail({
          body: { email, password: PASSWORD },
          returnHeaders: true,
        });
        if (!signedIn?.headers) throw new Error('no headers from sign-in');

        // Node's Headers hides `set-cookie` from .get(), so read the cookie
        // pair explicitly and hand it back as a request header.
        const setCookies = signedIn.headers.getSetCookie();
        if (!setCookies.length) throw new Error('sign-in set no cookie');
        const cookie = setCookies.map((entry) => entry.split(';')[0]).join('; ');

        const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
        if (!session?.user?.id) throw new Error('getSession returned no user');
        if (session.user.id !== userId) {
          throw new Error(`session user mismatch: ${session.user.id} !== ${userId}`);
        }
      },
    ]);

    checks.push([
      'organization + owner member attach to the user',
      async () => {
        const slug = `spike-hotel-${Date.now()}`;
        const organization = await mongoClient.organization.create({
          data: { id: randomUUID().replace(/-/g, ''), name: 'Spike Hotel', slug },
        });
        await mongoClient.member.create({
          data: {
            id: randomUUID().replace(/-/g, ''),
            organizationId: organization.id,
            userId,
            role: 'owner',
          },
        });
        const member = await mongoClient.member.findFirst({
          where: { organizationId: organization.id, userId },
        });
        if (!member) throw new Error('membership not persisted');
        if (member.role !== 'owner') throw new Error(`unexpected role: ${member.role}`);
      },
    ]);

    for (const [name, run] of checks) {
      try {
        await run();
        results.push({ name, ok: true });
        console.log(`✓ ${name}`);
      } catch (error) {
        results.push({ name, ok: false, error: (error as Error).message });
        console.error(`✗ ${name}\n  ${(error as Error).message}`);
      }
    }
  } finally {
    await mongoClient.$disconnect().catch(() => undefined);
    // Let the driver finish tearing down before the server process exits.
    await new Promise((resolve) => setTimeout(resolve, 750));

    // Stopping the in-memory server closes sockets the driver still watches;
    // the resulting ECONNRESET is teardown noise, not a check failure. The
    // driver writes it straight to stderr, so filter there.
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: any, ...rest: any[]): boolean => {
      if (String(chunk).includes('ECONNRESET')) return true;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      return realWrite(chunk, ...rest);
    };
    try {
      await mongod.stop({ force: true, doCleanup: true });
    } finally {
      process.stderr.write = realWrite;
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('Spike crashed:', error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
