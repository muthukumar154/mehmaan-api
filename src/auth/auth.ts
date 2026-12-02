import { randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { admin, organization } from 'better-auth/plugins';
import { mongoClient } from '../prisma/mongo.client';

const corsOrigins = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

/**
 * Better Auth owns users, sessions, organizations and memberships.
 * Phase 0 spike: Prisma adapter pointed at MongoDB with string `_id`s, so no
 * ObjectId cast is needed for Better Auth's generated ids.
 */
export const auth = betterAuth({
  appName: 'Mehmaan AI',
  baseURL: process.env.BETTER_AUTH_URL?.trim() || `http://localhost:${process.env.PORT ?? 3000}`,
  basePath: '/api/auth',
  secret: process.env.BETTER_AUTH_SECRET?.trim() || 'dev-insecure-secret-change-me',
  trustedOrigins: corsOrigins.length ? corsOrigins : undefined,
  database: prismaAdapter(mongoClient, { provider: 'mongodb' }),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
  },
  advanced: {
    database: {
      generateId: () => randomUUID().replace(/-/g, ''),
    },
  },
  plugins: [organization(), admin()],
});

export type Auth = typeof auth;
