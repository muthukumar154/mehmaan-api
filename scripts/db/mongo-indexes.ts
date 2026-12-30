import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { mongoClient } from '../../src/prisma/mongo.client';
import type { Prisma } from '../../src/generated/prisma-mongo';

/**
 * Creates the indexes Prisma cannot express on MongoDB: TTL expiry and indexes
 * on fields inside embedded documents.
 *
 * Declarative indexes live in prisma/mongo/schema.prisma and are applied by
 * `pnpm db:push:mongo`. Everything here is additive and idempotent, so it is
 * safe to run after every push and on every deploy.
 */

interface TtlIndex {
  collection: string;
  name: string;
  field: string;
  expireAfterSeconds: number;
}

interface RawIndex {
  collection: string;
  name: string;
  key: Record<string, number>;
  /** Unique indexes are refused when duplicates already exist; keep them rare. */
  unique?: boolean;
  /** Only documents matching this predicate take part in the index. */
  partialFilterExpression?: Record<string, unknown>;
}

const TTL_INDEXES: TtlIndex[] = [
  // Better Auth sessions: Mongo removes expired sessions.
  {
    collection: 'sessions',
    name: 'sessions_expiresAt_ttl',
    field: 'expiresAt',
    expireAfterSeconds: 0,
  },
  // Raw webhook payloads are an idempotency + debugging record, not an archive.
  {
    collection: 'webhook_events',
    name: 'webhook_events_receivedAt_ttl',
    field: 'receivedAt',
    expireAfterSeconds: 60 * 60 * 24 * 30,
  },
];

interface ExistingIndex {
  name?: string;
  key?: Record<string, number>;
  expireAfterSeconds?: number;
}

/**
 * Indexes on nested fields. Prisma's `@@index` only accepts top-level scalar
 * fields, so an embedded path like `channel.whatsappPhoneNumberId` has to be
 * created through the driver.
 */
const RAW_INDEXES: RawIndex[] = [
  {
    // Old business addresses still resolve (HotelRepository.findBySlug).
    collection: 'hotels',
    name: 'hotels_previousSlugs_idx',
    key: { previousSlugs: 1 },
  },
  {
    collection: 'hotels',
    name: 'hotels_channel_whatsappPhoneNumberId_idx',
    key: { 'channel.whatsappPhoneNumberId': 1 },
  },
  {
    // Inbound Instagram routing: webhook entry.id → hotel.
    collection: 'hotels',
    name: 'hotels_channel_instagramAccountId_idx',
    key: { 'channel.instagramAccountId': 1 },
  },
  {
    // Staff replies may be retried; only messages that carry a caller id are
    // constrained, so the thousands without one stay unaffected. `role` is part
    // of the key because one web-chat turn stores a guest message and an agent
    // reply under the same client id.
    collection: 'messages',
    name: 'messages_conversationId_role_clientMessageId_unique',
    key: { conversationId: 1, role: 1, clientMessageId: 1 },
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: 'string' } },
  },
  {
    // Hotel-wide reply listing for the QA export (scripts/qa/export-cases.ts).
    collection: 'messages',
    name: 'messages_hotelId_role_createdAt_idx',
    key: { hotelId: 1, role: 1, createdAt: -1 },
  },
  // Retail products. The schema declares these too, under the same names: here
  // they can be added to a live database without `db push`.
  {
    collection: 'products',
    name: 'products_hotelId_codeKey_key',
    key: { hotelId: 1, codeKey: 1 },
    unique: true,
  },
  {
    collection: 'products',
    name: 'products_hotelId_createdAt_idx',
    key: { hotelId: 1, createdAt: 1 },
  },
  {
    collection: 'product_variants',
    name: 'product_variants_productId_colour_size_key',
    key: { productId: 1, colour: 1, size: 1 },
    unique: true,
  },
  {
    collection: 'product_variants',
    name: 'product_variants_hotelId_idx',
    key: { hotelId: 1 },
  },
  {
    collection: 'product_vectors',
    name: 'product_vectors_hotelId_idx',
    key: { hotelId: 1 },
  },
  {
    collection: 'product_image_vectors',
    name: 'product_image_vectors_hotelId_idx',
    key: { hotelId: 1 },
  },
  // Retail orders.
  {
    collection: 'orders',
    name: 'orders_hotelId_code_key',
    key: { hotelId: 1, code: 1 },
    unique: true,
  },
  {
    collection: 'orders',
    name: 'orders_hotelId_idempotencyKey_key',
    key: { hotelId: 1, idempotencyKey: 1 },
    unique: true,
  },
  {
    collection: 'orders',
    name: 'orders_hotelId_number_idx',
    key: { hotelId: 1, number: 1 },
  },
  {
    collection: 'orders',
    name: 'orders_hotelId_status_createdAt_idx',
    key: { hotelId: 1, status: 1, createdAt: 1 },
  },
  {
    collection: 'orders',
    name: 'orders_status_holdExpiresAt_idx',
    key: { status: 1, holdExpiresAt: 1 },
  },
  {
    collection: 'order_events',
    name: 'order_events_orderId_createdAt_idx',
    key: { orderId: 1, createdAt: 1 },
  },
  {
    collection: 'size_charts',
    name: 'size_charts_hotelId_type_key',
    key: { hotelId: 1, type: 1 },
    unique: true,
  },
  {
    collection: 'instagram_posts',
    name: 'instagram_posts_hotelId_productId_idx',
    key: { hotelId: 1, productId: 1 },
  },
  {
    collection: 'instagram_publishes',
    name: 'instagram_publishes_hotelId_status_scheduledFor_idx',
    key: { hotelId: 1, status: 1, scheduledFor: 1 },
  },
  {
    collection: 'call_logs',
    name: 'call_logs_hotelId_callId_key',
    key: { hotelId: 1, callId: 1 },
    unique: true,
  },
  {
    collection: 'call_logs',
    name: 'call_logs_hotelId_startedAt_idx',
    key: { hotelId: 1, startedAt: 1 },
  },
  {
    collection: 'call_logs',
    name: 'call_logs_startedAt_idx',
    key: { startedAt: 1 },
  },
  {
    // The realty Leads page filters by who a lead is assigned to.
    collection: 'leads',
    name: 'leads_hotelId_assignedTo_idx',
    key: { hotelId: 1, assignedTo: 1 },
  },
  {
    collection: 'listings',
    name: 'listings_hotelId_codeKey_key',
    key: { hotelId: 1, codeKey: 1 },
    unique: true,
  },
  {
    collection: 'listings',
    name: 'listings_hotelId_status_deal_idx',
    key: { hotelId: 1, status: 1, deal: 1 },
  },
  {
    collection: 'listings',
    name: 'listings_hotelId_createdAt_idx',
    key: { hotelId: 1, createdAt: 1 },
  },
  {
    // One draft listing per Instagram post, even when two checks run at once.
    collection: 'listings',
    name: 'listings_hotelId_instagramMediaId_key',
    key: { hotelId: 1, instagramMediaId: 1 },
    unique: true,
    partialFilterExpression: { instagramMediaId: { $type: 'string' } },
  },
  {
    // One listing per row of the client's Supabase table.
    collection: 'listings',
    name: 'listings_hotelId_externalId_key',
    key: { hotelId: 1, externalId: 1 },
    unique: true,
    partialFilterExpression: { externalId: { $type: 'string' } },
  },
];

async function listIndexes(collection: string): Promise<ExistingIndex[]> {
  try {
    const result = (await mongoClient.$runCommandRaw({
      listIndexes: collection,
    })) as { cursor?: { firstBatch?: ExistingIndex[] } };
    return result.cursor?.firstBatch ?? [];
  } catch {
    // Collection does not exist yet.
    return [];
  }
}

/** True when another index already owns the same key pattern. */
function conflictingIndex(indexes: ExistingIndex[], field: string): ExistingIndex | undefined {
  return indexes.find(
    (index) =>
      index.key &&
      index.key[field] === 1 &&
      Object.keys(index.key).length === 1 &&
      typeof index.expireAfterSeconds !== 'number',
  );
}

async function main(): Promise<void> {
  if (!process.env.MONGODB_URL?.trim()) throw new Error('MONGODB_URL is required.');

  await mongoClient.$connect();

  let created = 0;
  let present = 0;

  try {
    for (const index of TTL_INDEXES) {
      const indexes = await listIndexes(index.collection);

      if (indexes.some((existing) => existing.name === index.name)) {
        present += 1;
        console.log(`= ${index.collection}.${index.name} (present)`);
        continue;
      }

      const conflict = conflictingIndex(indexes, index.field);
      if (conflict) {
        throw new Error(
          `${index.collection} already has a non-TTL index "${conflict.name}" on ${index.field}. ` +
            `Remove that @@index from the Prisma schema so the TTL index can own the key.`,
        );
      }

      await mongoClient.$runCommandRaw({
        createIndexes: index.collection,
        indexes: [
          {
            key: { [index.field]: 1 },
            name: index.name,
            expireAfterSeconds: index.expireAfterSeconds,
          },
        ],
      });
      created += 1;
      console.log(`+ ${index.collection}.${index.name} (ttl ${index.expireAfterSeconds}s)`);
    }

    for (const index of RAW_INDEXES) {
      const indexes = await listIndexes(index.collection);

      if (indexes.some((existing) => existing.name === index.name)) {
        present += 1;
        console.log(`= ${index.collection}.${index.name} (present)`);
        continue;
      }

      await mongoClient.$runCommandRaw({
        createIndexes: index.collection,
        indexes: [
          {
            key: index.key,
            name: index.name,
            ...(index.unique ? { unique: true } : {}),
            ...(index.partialFilterExpression
              ? { partialFilterExpression: index.partialFilterExpression }
              : {}),
          },
        ],
      } as Prisma.InputJsonObject);
      created += 1;
      console.log(`+ ${index.collection}.${index.name} (raw)`);
    }
  } finally {
    await mongoClient.$disconnect();
  }

  console.log(`\ncreated ${created}, present ${present}`);
}

main().catch((error: unknown) => {
  console.error('Index apply failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
