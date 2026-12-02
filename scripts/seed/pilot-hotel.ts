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

  const defaults = {
    address: {
      line1: null,
      line2: null,
      city: null,
      state: null,
      pincode: null,
      country: 'India',
      mapsUrl: null,
      latitude: null,
      longitude: null,
    },
    contact: { phone: null, whatsapp: null, email: null, website: null },
    persona: {
      agentName: 'Mehmaan',
      tone: 'warm, concise and helpful',
      greeting: null,
      signOff: null,
      welcomeImageUrl: null,
      defaultLocale: 'en',
      locales: ['en', 'hi'],
      useEmoji: true,
    },
    provider: { type: 'none', defaultRoomId: null, showPrices: false },
    channel: {
      whatsappEnabled: false,
      whatsappDisplayName: null,
      whatsappPhoneNumberId: null,
      flowEnabled: false,
      flowId: null,
    },
  };

  await mongoClient.$runCommandRaw({
    update: 'hotels',
    updates: [
      {
        q: { slug },
        u: { $set: { organizationId: organization.id } },
        multi: true,
      },
    ],
  });

  // Prisma cannot read a document whose non-null composite fields are missing
  // (it fails with "Attempted to serialize 'null'"), so legacy hotel documents
  // are repaired with a raw update before any typed read.
  await mongoClient.$runCommandRaw({
    update: 'hotels',
    updates: [
      {
        q: { persona: { $exists: false } },
        u: { $set: { persona: defaults.persona } },
        multi: true,
      },
      {
        q: { provider: { $exists: false } },
        u: { $set: { provider: defaults.provider } },
        multi: true,
      },
      {
        q: { channel: { $exists: false } },
        u: { $set: { channel: defaults.channel } },
        multi: true,
      },
      {
        q: { address: { $exists: false } },
        u: { $set: { address: defaults.address } },
        multi: true,
      },
      {
        q: { contact: { $exists: false } },
        u: { $set: { contact: defaults.contact } },
        multi: true,
      },
    ],
  });

  let hotel = await mongoClient.hotel.findUnique({ where: { slug } });
  if (!hotel) {
    hotel = await mongoClient.hotel.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        organizationId: organization.id,
        slug,
        name,
        timezone,
        ...defaults,
      },
    });
  } else {
    hotel = await mongoClient.hotel.update({
      where: { id: hotel.id },
      data: {
        name,
        timezone,
        organizationId: organization.id,
        // Backfill documents created before persona/provider/channel existed.
        ...(hotel.persona ? {} : { persona: defaults.persona }),
        ...(hotel.provider ? {} : { provider: defaults.provider }),
        ...(hotel.channel ? {} : { channel: defaults.channel }),
        ...(hotel.address ? {} : { address: defaults.address }),
        ...(hotel.contact ? {} : { contact: defaults.contact }),
      },
    });
  }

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
