import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { ConversationRepository } from '../../src/prisma/mongo/repositories/conversation.repository';
import type { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import type { InquiryRepository } from '../../src/prisma/mongo/repositories/inquiry.repository';
import type { LeadRepository } from '../../src/prisma/mongo/repositories/lead.repository';
import type { MessageRepository } from '../../src/prisma/mongo/repositories/message.repository';
import type {
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../../src/prisma/mongo/repositories/ops.repository';
import type {
  EmailOutboxRepository,
  OutboxJobRepository,
} from '../../src/prisma/mongo/repositories/outbox.repository';

/**
 * Week 1 gate: the repository layer does what the Mongo schema promises.
 *
 * Runs against a real single-node replica set because Prisma's MongoDB
 * connector writes inside a transaction (P2031 on a standalone mongod).
 *
 * Verifies the behaviours that MongoDB makes non-obvious:
 *   1. conversation ensure is race-safe and the inline window rolls over
 *   2. the message archive keeps every turn
 *   3. inquiry transitions write history events
 *   4. webhook delivery is idempotent
 *   5. knowledge gaps aggregate instead of duplicating
 *   6. email/outbox idempotency keys dedupe retries
 *   7. outbox jobs are leased exactly once
 *
 * Run with: pnpm spike:repositories
 */
const CHECKS: Array<[string, (ctx: Repos) => Promise<void> | void]> = [];
const results: Array<{ name: string; ok: boolean; error?: string }> = [];

interface Repos {
  hotels: HotelRepository;
  conversations: ConversationRepository;
  messages: MessageRepository;
  leads: LeadRepository;
  inquiries: InquiryRepository;
  webhooks: WebhookEventRepository;
  gaps: KnowledgeGapRepository;
  emails: EmailOutboxRepository;
  jobs: OutboxJobRepository;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

const HOTEL_ID = 'hotel-spike';

interface DeclaredUnique {
  collection: string;
  fields: string[];
}

/**
 * Reads the `@@unique` / `@unique` declarations out of the Prisma schema.
 *
 * `pnpm db:push:mongo` applies these in Atlas, but an in-memory server starts
 * empty. Creating them from the schema file means the idempotency checks below
 * fail if someone deletes a uniqueness guarantee the repositories rely on.
 */
function declaredUniques(schemaPath: string): DeclaredUnique[] {
  const schema = readFileSync(schemaPath, 'utf8');
  const uniques: DeclaredUnique[] = [];
  const modelPattern = /model\s+(\w+)\s*\{([\s\S]*?)\n\}/g;

  let modelMatch: RegExpExecArray | null;
  while ((modelMatch = modelPattern.exec(schema))) {
    const [, modelName, body] = modelMatch;
    const collection = /@@map\("([^"]+)"\)/.exec(body)?.[1] ?? modelName;

    const compoundPattern = /@@unique\(\[([^\]]+)\]\)/g;
    let compoundMatch: RegExpExecArray | null;
    while ((compoundMatch = compoundPattern.exec(body))) {
      const fields = compoundMatch[1]
        .split(',')
        .map((field) => field.trim())
        .filter(Boolean);
      if (fields.length) uniques.push({ collection, fields });
    }

    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('@@') || line.startsWith('//')) continue;
      const single = /^(\w+)\s+\S+.*@unique\b/.exec(line);
      if (single && single[1] !== 'id') {
        uniques.push({ collection, fields: [single[1]] });
      }
    }
  }
  return uniques;
}

async function main(): Promise<void> {
  const mongod = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: 'mehmaan_repo_spike' },
  });
  const uri = mongod.getUri('mehmaan_repo_spike');
  process.env.MONGODB_URL = uri;

  const { mongoClient } = await import('../../src/prisma/mongo.client');
  const { HotelRepository } = await import('../../src/prisma/mongo/repositories/hotel.repository');
  const { ConversationRepository } =
    await import('../../src/prisma/mongo/repositories/conversation.repository');
  const { MessageRepository } =
    await import('../../src/prisma/mongo/repositories/message.repository');
  const { LeadRepository } = await import('../../src/prisma/mongo/repositories/lead.repository');
  const { InquiryRepository } =
    await import('../../src/prisma/mongo/repositories/inquiry.repository');
  const { WebhookEventRepository } =
    await import('../../src/prisma/mongo/repositories/ops.repository');
  const { KnowledgeGapRepository } =
    await import('../../src/prisma/mongo/repositories/ops.repository');
  const { EmailOutboxRepository } =
    await import('../../src/prisma/mongo/repositories/outbox.repository');
  const { OutboxJobRepository } =
    await import('../../src/prisma/mongo/repositories/outbox.repository');

  const repos: Repos = {
    hotels: new HotelRepository(),
    conversations: new ConversationRepository(),
    messages: new MessageRepository(),
    leads: new LeadRepository(),
    inquiries: new InquiryRepository(),
    webhooks: new WebhookEventRepository(),
    gaps: new KnowledgeGapRepository(),
    emails: new EmailOutboxRepository(),
    jobs: new OutboxJobRepository(),
  };

  try {
    await mongoClient.$connect();
    await mongoClient.$runCommandRaw({ ping: 1 });

    const uniques = declaredUniques(
      join(__dirname, '..', '..', 'prisma', 'mongo', 'schema.prisma'),
    );
    for (const unique of uniques) {
      await mongoClient.$runCommandRaw({
        createIndexes: unique.collection,
        indexes: [
          {
            key: Object.fromEntries(unique.fields.map((field) => [field, 1])),
            name: `${unique.collection}_${unique.fields.join('_')}_key`,
            unique: true,
          },
        ],
      });
    }
    console.log(`applied ${uniques.length} declared unique indexes\n`);

    let conversationId = '';

    CHECKS.push([
      'ensure() is race-safe and reuses one conversation',
      async (repo) => {
        const [a, b] = await Promise.all([
          repo.conversations.ensure({
            hotelId: HOTEL_ID,
            channel: 'whatsapp',
            channelUserId: '9199',
          }),
          repo.conversations.ensure({
            hotelId: HOTEL_ID,
            channel: 'whatsapp',
            channelUserId: '9199',
          }),
        ]);
        assertEqual(a.id, b.id, 'concurrent ensure ids');
        assertEqual(
          (await mongoClient.conversation.findMany({ where: { hotelId: HOTEL_ID } })).length,
          1,
          'row count',
        );

        const third = await repo.conversations.ensure({
          hotelId: HOTEL_ID,
          channel: 'whatsapp',
          channelUserId: '9199',
        });
        assertEqual(third.id, a.id, 'sequential ensure id');
        conversationId = a.id;
      },
    ]);

    CHECKS.push([
      'appendTurn keeps the last 20 turns inline and archives the rest',
      async (repo) => {
        const base = Date.now();
        let archivedTotal = 0;

        for (let index = 0; index < 25; index += 1) {
          const result = await repo.conversations.appendTurn(conversationId, {
            id: `turn-${index}`,
            direction: 'inbound',
            role: 'guest',
            type: 'text',
            text: `message ${index}`,
            createdAt: new Date(base + index * 1_000),
          });
          archivedTotal += result.archived.length;
        }

        const conversation = await repo.conversations.findById(conversationId);
        assert(conversation, 'conversation exists');
        assertEqual(conversation.messages.length, 20, 'inline window');
        assertEqual(conversation.messageCount, 25, 'message count');
        assertEqual(conversation.messages[19].text, 'message 24', 'newest inline turn');
        assertEqual(conversation.messages[0].text, 'message 5', 'oldest inline turn');
        assertEqual(archivedTotal, 5, 'archived during rollover');
        assertEqual(conversation.lastInboundAt?.getTime(), base + 24_000, 'last inbound at');
      },
    ]);

    CHECKS.push([
      'message archive returns the newest first and honours paging',
      async (repo) => {
        const createdAt = new Date();
        await repo.messages.createMany([
          {
            hotelId: HOTEL_ID,
            conversationId,
            direction: 'inbound',
            role: 'guest',
            text: 'older',
            createdAt: new Date(createdAt.getTime() - 60_000),
          },
          {
            hotelId: HOTEL_ID,
            conversationId,
            direction: 'outbound',
            role: 'agent',
            text: 'newer',
            createdAt,
            providerMessageId: 'wamid-spike-1',
          },
        ]);

        const page = await repo.messages.listByConversation(conversationId, { take: 2 });
        assertEqual(page.length, 2, 'page size');
        assertEqual(page[0].text, 'newer', 'newest first');

        const before = await repo.messages.listByConversation(conversationId, {
          before: createdAt,
        });
        assertEqual(before.length, 1, 'before cursor');
        assertEqual(before[0].text, 'older', 'before cursor row');

        const byWa = await repo.messages.findByProviderMessageId('wamid-spike-1');
        assert(byWa, 'wa message id lookup');
        assertEqual(byWa.text, 'newer', 'wa message id row');
      },
    ]);

    CHECKS.push([
      'lead and inquiry lifecycle writes status history',
      async (repo) => {
        const lead = await repo.leads.create({
          hotelId: HOTEL_ID,
          conversationId,
          phone: '9199',
          intent: 'booking',
        });
        assert(lead.id, 'lead id');

        const inquiry = await repo.inquiries.create({
          hotelId: HOTEL_ID,
          leadId: lead.id,
          conversationId,
          stay: { checkIn: '2026-12-20', checkOut: '2026-12-22', adults: 2, children: 0, rooms: 1 },
          guest: { name: 'Spike Guest', phone: '9199' },
        });
        assertEqual(inquiry.status, 'collecting', 'new inquiry status');

        const quoted = await repo.inquiries.attachQuote(inquiry.id, {
          name: 'Deluxe',
          providerRoomId: 'room-1',
          nightlyRate: 6500,
          currency: 'INR',
          quoteId: 'quote-1',
          providerType: 'none',
        });
        assert(quoted, 'quoted inquiry');
        assertEqual(quoted.status, 'quoted', 'quoted status');
        assertEqual(quoted.stay.checkIn, '2026-12-20', 'stay preserved');

        const won = await repo.inquiries.transition({
          inquiryId: inquiry.id,
          toStatus: 'won',
          actorType: 'staff',
          actorId: 'user-1',
        });
        assert(won, 'won inquiry');
        assertEqual(won.status, 'won', 'won status');

        // No-op transitions must not spam the history.
        await repo.inquiries.transition({ inquiryId: inquiry.id, toStatus: 'won' });

        const events = await mongoClient.inquiryEvent.findMany({
          where: { inquiryId: inquiry.id },
          orderBy: { createdAt: 'asc' },
        });
        assertEqual(events.length, 2, 'history events');
        assertEqual(events[0].toStatus, 'quoted', 'first event');
        assertEqual(events[1].fromStatus, 'quoted', 'second event from');
        assertEqual(events[1].toStatus, 'won', 'second event to');
        assertEqual(events[1].actorType, 'staff', 'actor type');
      },
    ]);

    CHECKS.push([
      'webhook delivery is recorded once',
      async (repo) => {
        const first = await repo.webhooks.recordOnce({
          provider: 'whatsapp',
          eventId: 'wamid-event-1',
          hotelId: HOTEL_ID,
          payload: { status: 'delivered' },
        });
        assertEqual(first.created, true, 'first delivery created');

        const second = await repo.webhooks.recordOnce({
          provider: 'whatsapp',
          eventId: 'wamid-event-1',
          hotelId: HOTEL_ID,
        });
        assertEqual(second.created, false, 'duplicate delivery rejected');
        assertEqual(second.event.id, first.event.id, 'same row');

        await repo.webhooks.markProcessed(second.event.id);
        const stored = await mongoClient.webhookEvent.findUnique({
          where: { id: first.event.id },
        });
        assertEqual(stored?.status, 'processed', 'processed status');
        assert(stored?.processedAt, 'processed timestamp');
      },
    ]);

    CHECKS.push([
      'knowledge gaps aggregate by hash',
      async (repo) => {
        const question = 'Do you have an airport pick-up?';
        await repo.gaps.record({
          hotelId: HOTEL_ID,
          question,
          normalized: 'airport pickup',
          hash: 'hash-airport',
          conversationId,
        });
        const second = await repo.gaps.record({
          hotelId: HOTEL_ID,
          question,
          normalized: 'airport pickup',
          hash: 'hash-airport',
          conversationId,
        });
        assertEqual(second.occurrences, 2, 'occurrence count');
        assertEqual(
          (await mongoClient.knowledgeGap.findMany({ where: { hotelId: HOTEL_ID } })).length,
          1,
          'one gap row',
        );

        await repo.gaps.markAnswered(second.id, 'kb-source-1');
        const resolved = await mongoClient.knowledgeGap.findUnique({ where: { id: second.id } });
        assertEqual(resolved?.status, 'answered', 'answered status');
        assertEqual(resolved?.resolvedSourceId, 'kb-source-1', 'resolved source');
      },
    ]);

    CHECKS.push([
      'email outbox dedupes on idempotency key and backs off',
      async (repo) => {
        const key = randomUUID();
        const first = await repo.emails.enqueue({
          hotelId: HOTEL_ID,
          to: ['frontdesk@pilot.test'],
          subject: 'New question',
          templateId: 'knowledge-gap',
          payload: { question: 'Parking?' },
          idempotencyKey: key,
        });
        const second = await repo.emails.enqueue({
          hotelId: HOTEL_ID,
          to: ['frontdesk@pilot.test'],
          subject: 'New question',
          templateId: 'knowledge-gap',
          payload: { question: 'Parking?' },
          idempotencyKey: key,
        });
        assertEqual(first.id, second.id, 'deduped row');

        const due = await repo.emails.listDue();
        assert(
          due.some((email: { id: string }) => email.id === first.id),
          'due email listed',
        );

        await repo.emails.markFailed({
          id: first.id,
          error: 'smtp timeout',
          attempts: 1,
          nextAttemptAt: new Date(Date.now() + 60_000),
        });
        const retry = await mongoClient.emailOutbox.findUnique({ where: { id: first.id } });
        assertEqual(retry?.status, 'pending', 'retry status');
        assertEqual(retry?.attempts, 1, 'attempt count');

        await repo.emails.markFailed({
          id: first.id,
          error: 'smtp timeout',
          attempts: 5,
          nextAttemptAt: new Date(),
        });
        const failed = await mongoClient.emailOutbox.findUnique({ where: { id: first.id } });
        assertEqual(failed?.status, 'failed', 'failed after max attempts');

        const afterFailure = await repo.emails.listDue();
        assert(
          !afterFailure.some((email: { id: string }) => email.id === first.id),
          'failed email not due',
        );
      },
    ]);

    CHECKS.push([
      'outbox jobs are leased by exactly one worker',
      async (repo) => {
        const job = await repo.jobs.enqueue({
          type: 'kb.ingest',
          payload: { hotelId: HOTEL_ID },
          idempotencyKey: randomUUID(),
        });

        const lease = new Date(Date.now() + 30_000);
        const [a, b] = await Promise.all([
          repo.jobs.claim(job.id, lease),
          repo.jobs.claim(job.id, lease),
        ]);
        assertEqual([a, b].filter(Boolean).length, 1, 'single claim winner');

        assertEqual(
          await repo.jobs.claim(job.id, lease),
          false,
          'second claim after lease is refused',
        );

        await repo.jobs.complete(job.id);
        const done = await mongoClient.outboxJob.findUnique({ where: { id: job.id } });
        assertEqual(done?.status, 'done', 'done status');
        assertEqual(done?.leaseUntil, null, 'lease cleared');
      },
    ]);

    CHECKS.push([
      'hotel kb version bumps monotonically',
      async (repo) => {
        await mongoClient.hotel.create({
          data: {
            id: HOTEL_ID,
            organizationId: 'org-spike',
            slug: 'spike-hotel',
            name: 'Spike Hotel',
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
              tone: 'warm',
              greeting: null,
              signOff: null,
              welcomeImageUrl: null,
              defaultLocale: 'en',
              locales: ['en'],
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
          },
        });

        const first = await repo.hotels.bumpKbVersion(HOTEL_ID);
        assertEqual(first?.kbVersion, 1, 'first bump');
        const second = await repo.hotels.bumpKbVersion(HOTEL_ID);
        assertEqual(second?.kbVersion, 2, 'second bump');
        assert(second?.lastIngestedAt, 'ingested timestamp');

        assertEqual(
          await repo.hotels.findBySlug('spike-hotel').then((hotel) => hotel?.id),
          HOTEL_ID,
          'slug lookup',
        );
        assertEqual(await repo.hotels.findById('missing'), null, 'missing hotel');
      },
    ]);

    for (const [name, run] of CHECKS) {
      try {
        await run(repos);
        results.push({ name, ok: true });
        console.log(`✓ ${name}`);
      } catch (error) {
        results.push({ name, ok: false, error: (error as Error).message });
        console.error(`✗ ${name}\n  ${(error as Error).message}`);
      }
    }
  } finally {
    await mongoClient.$disconnect().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 750));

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

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('Spike crashed:', error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
