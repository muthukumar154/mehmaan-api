import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ConversationsController } from '../../../src/conversations/conversations.controller';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import {
  MemberRepository,
  OrganizationRepository,
} from '../../../src/prisma/mongo/repositories/organization.repository';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { AuditLogRepository } from '../../../src/prisma/mongo/repositories/ops.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import type { OutboxJob } from '../../../src/generated/prisma-mongo';
import { selectRunnableJobs } from '../../../src/jobs/worker';
import { WHATSAPP_SEND_JOB, inboundOrderingKey, sendOrderingKey } from '../../../src/whatsapp/jobs';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { parseWhatsappWebhook } from '../../../src/whatsapp/payload';
import { assert, assertEqual } from '../assert';

/**
 * Failure modes that duplicate a send or mislabel a conversation: a
 * double-clicked staff reply, delivery callbacks arriving out of order, and a
 * formatted phone number creating a second guest identity.
 */

const HOTEL_DEFAULTS = {
  timezone: 'Asia/Kolkata',
  persona: {
    agentName: 'Asha',
    tone: 'warm and concise',
    greeting: null,
    signOff: null,
    welcomeImageUrl: null,
    defaultLocale: 'en',
    locales: ['en', 'hi'],
    useEmoji: false,
  },
  provider: { type: 'none', defaultRoomId: null, showPrices: false },
  channel: {
    whatsappEnabled: true,
    whatsappDisplayName: 'Asha',
    whatsappPhoneNumberId: 'pnid-correctness-eval',
    flowEnabled: false,
    flowId: null,
  },
  address: {
    line1: null,
    line2: null,
    city: 'Pune',
    state: null,
    pincode: null,
    country: 'India',
    mapsUrl: null,
    latitude: null,
    longitude: null,
  },
  contact: { phone: null, whatsapp: null, email: null, website: null },
};

export const whatsappCorrectnessCase = {
  name: 'whatsapp-correctness',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }

    // ── Phone normalisation is pure ────────────────────────────────────
    const parsed = parseWhatsappWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pnid-correctness-eval' },
                messages: [
                  {
                    from: '+91 98765 43210',
                    id: 'wamid.eval.phone',
                    timestamp: '1764745200',
                    type: 'text',
                    text: { body: 'hello' },
                  },
                ],
                statuses: [
                  {
                    id: 'wamid.eval.phone',
                    status: 'delivered',
                    recipient_id: '+91 98765 43210',
                    timestamp: '1764745201',
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assertEqual(parsed.messages[0]?.waId, '919876543210', 'inbound phone normalised');
    assertEqual(parsed.statuses[0]?.recipientId, '919876543210', 'status phone normalised');

    // ── Per-key FIFO is pure ──────────────────────────────────────────
    const now = new Date();
    const orderingJob = (id: string, orderingKey: string | null, dueInMs: number): OutboxJob => ({
      id,
      type: 'eval.order',
      payload: {},
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(now.getTime() + dueInMs),
      leaseUntil: null,
      lastError: null,
      idempotencyKey: `eval:${id}`,
      orderingKey,
      createdAt: now,
      updatedAt: now,
    });

    const heldBack = selectRunnableJobs(
      [
        orderingJob('older', 'conversation:1', 60_000),
        orderingJob('newer', 'conversation:1', -1_000),
      ],
      now,
    );
    assertEqual(heldBack.length, 0, 'newer job waits while the older one backs off');

    const fifo = selectRunnableJobs(
      [
        orderingJob('older', 'conversation:1', -1_000),
        orderingJob('newer', 'conversation:1', -1_000),
      ],
      now,
    );
    assertEqual(fifo.length, 1, 'one job per ordering key per selection');
    assertEqual(fifo[0]?.id, 'older', 'the older job runs first');

    const independent = selectRunnableJobs(
      [
        orderingJob('a', 'conversation:1', -1_000),
        orderingJob('b', 'conversation:2', -1_000),
        orderingJob('c', null, -1_000),
      ],
      now,
      3,
    );
    assertEqual(independent.length, 3, 'distinct keys and unkeyed jobs are not blocked');

    assertEqual(
      selectRunnableJobs([orderingJob('later', null, 60_000)], now).length,
      0,
      'an unkeyed job still waits for its backoff',
    );

    assertEqual(inboundOrderingKey('h1', '919'), 'inbound:h1:919', 'inbound key is per guest');
    assertEqual(sendOrderingKey('c1'), 'send:c1', 'send key is per conversation');

    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const jobs = new OutboxJobRepository();
    const audit = new AuditLogRepository();

    const outbound = new ChannelOutboundService(messages, conversations, jobs);
    const controller = new ConversationsController(
      conversations,
      messages,
      new MemberRepository(),
      outbound,
      audit,
    );

    const stamp = Date.now();
    const slug = `correctness-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Correctness Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Correctness Eval Hotel',
      ...HOTEL_DEFAULTS,
    });

    const waId = `9198${String(stamp).slice(-8)}`;
    const actor = {
      userId: 'eval-owner',
      platformAdmin: false,
      memberships: [{ hotelId: hotel.id, role: 'owner' as const }],
    };
    const orderingJobIds: string[] = [];

    try {
      const conversation = await conversations.ensure({
        hotelId: hotel.id,
        channel: 'whatsapp',
        channelUserId: waId,
        contact: { phone: waId, name: 'Correctness Guest', locale: 'en' },
      });

      const guestMessageId = randomUUID().replace(/-/g, '');
      await messages.create({
        id: guestMessageId,
        hotelId: hotel.id,
        conversationId: conversation.id,
        providerMessageId: `wamid.${stamp}.guest`,
        direction: 'inbound',
        role: 'guest',
        type: 'text',
        text: 'Is the pool open?',
      });
      await conversations.update(conversation.id, {
        serviceWindowEndsAt: new Date(Date.now() + 60 * 60 * 1_000),
      });

      // ── A double-clicked staff reply is one message ──────────────────
      const first = await controller.reply(hotel, actor, conversation.id, {
        text: 'Yes, until 8 pm.',
        clientMessageId: 'staff-send-1',
      });
      assertEqual(first.duplicate, false, 'first send is stored');

      const replay = await controller.reply(hotel, actor, conversation.id, {
        text: 'Yes, until 8 pm.',
        clientMessageId: 'staff-send-1',
      });
      assertEqual(replay.messageId, first.messageId, 'replay returns the same message');
      assertEqual(replay.duplicate, true, 'replay is marked duplicate');

      // ── A new message id is a second send ────────────────────────────
      const second = await controller.reply(hotel, actor, conversation.id, {
        text: 'Towels are in the cupboard.',
        clientMessageId: 'staff-send-2',
      });
      assert(first.messageId !== second.messageId, 'different client ids are distinct');

      const staffMessages = (await messages.listByConversation(conversation.id)).filter(
        (message) => message.role === 'staff',
      );
      assertEqual(staffMessages.length, 2, 'two staff messages, not three');
      assertEqual(staffMessages[0].role, 'staff', 'staff replies are attributed to staff');

      const storedConversation = await conversations.findById(conversation.id);
      assertEqual(storedConversation?.lastMessageRole, 'staff', 'preview says staff');
      assertEqual(storedConversation?.botPaused, true, 'reply still pauses the bot');

      const sendJobs = (await jobs.list({ type: WHATSAPP_SEND_JOB, take: 100 })).jobs.filter(
        (job) => (job.payload as { hotelId?: string }).hotelId === hotel.id,
      );
      assertEqual(sendJobs.length, 2, 'one send job per staff message');

      // ── Delivery callbacks only move forward ─────────────────────────
      const agentMessage = await messages.create({
        id: randomUUID().replace(/-/g, ''),
        hotelId: hotel.id,
        conversationId: conversation.id,
        providerMessageId: `wamid.${stamp}.agent`,
        direction: 'outbound',
        role: 'agent',
        type: 'text',
        text: 'Yes, until 8 pm.',
        payload: {},
      });

      const delivery = async (status: string, at: string) => {
        await messages.mergeDelivery(agentMessage.id, { status, at });
        const fresh = await messages.findById(agentMessage.id);
        return (fresh?.payload as { delivery?: { status?: string; at?: string } } | null)?.delivery;
      };

      assertEqual((await delivery('sent', 't1'))?.status, 'sent', 'sent recorded');
      assertEqual((await delivery('delivered', 't2'))?.status, 'delivered', 'delivered recorded');
      assertEqual((await delivery('read', 't3'))?.status, 'read', 'read recorded');

      const lateSent = await delivery('sent', 't4');
      assertEqual(lateSent?.status, 'read', 'late sent does not regress read');
      assertEqual(lateSent?.at, 't3', 'regression keeps the newer timestamp');

      assertEqual((await delivery('failed', 't5'))?.status, 'failed', 'failure recorded');
      assertEqual((await delivery('delivered', 't6'))?.status, 'failed', 'failure is terminal');
      assertEqual((await delivery('failed', 't7'))?.at, 't5', 'duplicate failure is ignored');

      // ── The FIFO guard holds against stored jobs, not just the selector ─
      const orderingKey = `eval-order:${stamp}`;
      const olderJob = await jobs.enqueue({
        type: 'eval.order',
        payload: { position: 1 },
        idempotencyKey: `${orderingKey}:1`,
        orderingKey,
      });
      const newerJob = await jobs.enqueue({
        type: 'eval.order',
        payload: { position: 2 },
        idempotencyKey: `${orderingKey}:2`,
        orderingKey,
      });
      orderingJobIds.push(olderJob.id, newerJob.id);

      // The older job is backing off; the newer one is due.
      await mongoClient.outboxJob.update({
        where: { id: olderJob.id },
        data: {
          createdAt: new Date(Date.now() - 60_000),
          nextAttemptAt: new Date(Date.now() + 60_000),
        },
      });

      const pendingForKey = (await jobs.listPending(100)).filter(
        (job) => job.orderingKey === orderingKey,
      );
      assertEqual(pendingForKey[0]?.id, olderJob.id, 'pending list is oldest first');
      assertEqual(
        selectRunnableJobs(pendingForKey, new Date()).length,
        0,
        'a stored backoff blocks the newer job',
      );

      await mongoClient.outboxJob.update({
        where: { id: olderJob.id },
        data: { nextAttemptAt: new Date(Date.now() - 1_000) },
      });
      const runnableForKey = selectRunnableJobs(
        (await jobs.listPending(100)).filter((job) => job.orderingKey === orderingKey),
        new Date(),
      );
      assertEqual(runnableForKey[0]?.id, olderJob.id, 'the older stored job runs first');

      // ── The partial unique index is enforced ────────────────────────
      // Assertion is behavioural: `listIndexes` cannot be read through
      // `$runCommandRaw` because its `partialFilterExpression` contains
      // `$type`, which Prisma's raw JSON deserializer rejects.
      await messages.create({
        id: randomUUID().replace(/-/g, ''),
        hotelId: hotel.id,
        conversationId: conversation.id,
        direction: 'outbound',
        role: 'staff',
        type: 'text',
        text: 'First.',
        clientMessageId: 'index-probe',
      });

      let duplicateError: unknown;
      try {
        await messages.create({
          id: randomUUID().replace(/-/g, ''),
          hotelId: hotel.id,
          conversationId: conversation.id,
          direction: 'outbound',
          role: 'staff',
          type: 'text',
          text: 'Second.',
          clientMessageId: 'index-probe',
        });
      } catch (error) {
        duplicateError = error;
      }
      assert(
        (duplicateError as { code?: string } | undefined)?.code === 'P2002',
        'client message id unique index present',
      );

      console.log('  staff idempotency, delivery ordering and phone normalisation verified');
    } finally {
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.auditLog.deleteMany({ where: { hotelId: hotel.id } });

      const leftoverJobs = await mongoClient.outboxJob.findMany({
        where: { type: WHATSAPP_SEND_JOB, status: 'pending' },
      });
      const jobIds = leftoverJobs
        .filter((job) => (job.payload as { hotelId?: string }).hotelId === hotel.id)
        .map((job) => job.id);
      if (jobIds.length) {
        await mongoClient.outboxJob.deleteMany({ where: { id: { in: jobIds } } });
      }
      if (orderingJobIds.length) {
        await mongoClient.outboxJob.deleteMany({ where: { id: { in: orderingJobIds } } });
      }

      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
    }
  },
};
