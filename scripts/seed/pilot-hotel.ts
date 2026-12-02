import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { randomUUID } from 'node:crypto';
import { auth } from '../../src/auth/auth';
import { mongoClient } from '../../src/prisma/mongo.client';

/**
 * Seeds one pilot hotel: Better Auth organization, Hotel row, and an Owner
 * user + membership. Re-runnable; never deletes anything.
 *
 *   SEED_HOTEL_SLUG=pilot-hotel \
 *   SEED_OWNER_EMAIL=owner@example.com \
 *   SEED_OWNER_PASSWORD=change-me-now \
 *   pnpm seed:pilot
 */
async function main(): Promise<void> {
  if (!process.env.MONGODB_URL?.trim()) {
    throw new Error('MONGODB_URL is required to seed.');
  }

  const slug = process.env.SEED_HOTEL_SLUG?.trim() || 'pilot-hotel';
  const name = process.env.SEED_HOTEL_NAME?.trim() || 'Pilot Hotel';
  const timezone = process.env.SEED_HOTEL_TIMEZONE?.trim() || 'Asia/Kolkata';
  const ownerEmail = process.env.SEED_OWNER_EMAIL?.trim();
  const ownerPassword = process.env.SEED_OWNER_PASSWORD?.trim();
  const ownerName = process.env.SEED_OWNER_NAME?.trim() || 'Hotel Owner';

  await mongoClient.$connect();

  const organization = await mongoClient.organization.upsert({
    where: { slug },
    update: { name },
    create: { id: randomUUID().replace(/-/g, ''), slug, name },
  });

  const hotel = await mongoClient.hotel.upsert({
    where: { slug },
    update: { name, timezone },
    create: { id: randomUUID().replace(/-/g, ''), slug, name, timezone },
  });

  console.log(`hotel:        ${hotel.slug} (${hotel.id})`);
  console.log(`organization: ${organization.slug} (${organization.id})`);

  if (!ownerEmail || !ownerPassword) {
    console.log('SEED_OWNER_EMAIL / SEED_OWNER_PASSWORD not set — skipping owner creation.');
    return;
  }

  const existingUser = await mongoClient.user.findUnique({ where: { email: ownerEmail } });
  let userId: string;
  if (!existingUser) {
    const result = await auth.api.signUpEmail({
      body: { email: ownerEmail, password: ownerPassword, name: ownerName },
    });
    userId = result.user.id;
    console.log(`owner:        created ${ownerEmail}`);
  } else {
    userId = existingUser.id;
    console.log(`owner:        existing ${ownerEmail}`);
  }

  const membership = await mongoClient.member.findFirst({
    where: { organizationId: organization.id, userId },
  });

  if (!membership) {
    await mongoClient.member.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        organizationId: organization.id,
        userId,
        role: 'owner',
      },
    });
    console.log(`member:       linked ${ownerEmail} as owner`);
  } else {
    console.log(`member:       already linked as ${membership.role}`);
  }
}

main()
  .catch((error: unknown) => {
    console.error('Seed failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    void mongoClient.$disconnect();
  });
