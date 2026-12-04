import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '../../../src/config/config.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { ModelService } from '../../../src/llm/model.service';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { InquiryRepository } from '../../../src/prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import { EmailOutboxRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ReplyService } from '../../../src/agent/reply.service';
import { BookingService } from '../../../src/booking/booking.service';
import { MailService } from '../../../src/mail/mail.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import { assert, assertEqual } from '../assert';

/**
 * End-to-end guest turn against real MongoDB and Postgres.
 *
 * The model and embedder are forced to their deterministic providers, so this
 * exercises prompt assembly, retrieval, persistence, idempotency, handoff
 * pausing and conversation reuse without spending API credits or depending on
 * model wording.
 */

const BREAKFAST = `# Breakfast

Breakfast is served from 7:00 am to 10:30 am in the courtyard restaurant.

## Room service

Room service runs 24 hours.`;

const PETS = `# Pets

Pets are not allowed, except registered assistance dogs.

Smoking is not allowed indoors.`;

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
    whatsappEnabled: false,
    whatsappDisplayName: null,
    whatsappPhoneNumberId: null,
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

export const replyFlowCase = {
  name: 'reply-flow',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim() || !process.env.KB_DATABASE_URL?.trim()) {
      console.log('  skipped: MONGODB_URL or KB_DATABASE_URL is not set');
      return;
    }

    process.env.LLM_PROVIDER = 'fake';
    process.env.EMBEDDING_PROVIDER = 'fake';

    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
    const models = new ModelService(config);
    const knowledge = new KnowledgeRepository();
    const ingestion = new IngestionService(knowledge, embeddings);
    const retrieval = new RetrievalService(knowledge, embeddings);
    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const replies = new ReplyService(
      hotels,
      conversations,
      messages,
      new ConversationTurnService(
        conversations,
        messages,
        retrieval,
        models,
        new BookingService(
          new InquiryRepository(),
          conversations,
          new LeadRepository(),
          new MailService(config, new EmailOutboxRepository()),
        ),
      ),
    );

    const stamp = Date.now();
    const slug = `reply-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Reply Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Reply Eval Hotel',
      ...HOTEL_DEFAULTS,
    });

    try {
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'dining',
        externalKey: 'breakfast',
        title: 'Breakfast Menu',
        body: BREAKFAST,
      });
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'policies',
        externalKey: 'pets',
        title: 'Pet Policy',
        body: PETS,
      });

      // ── First turn creates the conversation ───────────────────────────
      const first = await replies.handle({
        hotelSlug: slug,
        message: 'What time is breakfast?',
      });

      assert(first.reply, 'first reply exists');
      assert(first.reply?.includes('7:00 am'), `breakfast fact used: ${first.reply}`);
      assertEqual(first.provider, 'fake', 'deterministic provider');
      assertEqual(first.intent, 'dining', 'intent detected');
      assertEqual(first.awaitingStaff, false, 'not handed off');
      assertEqual(first.replayed, false, 'not replayed');
      assert(
        first.sources.some((source) => source.title === 'Breakfast Menu'),
        'source attributed',
      );
      assertEqual(first.sessionId.length, 32, 'generated session id');

      let conversation = await conversations.findById(first.conversationId);
      assert(conversation, 'conversation persisted');
      assertEqual(conversation?.messages.length, 2, 'inbound and outbound inline');
      assertEqual(conversation?.messageCount, 2, 'message count');
      assertEqual(conversation?.status, 'active', 'active after a normal turn');
      assertEqual(conversation?.context?.intent, 'dining', 'context intent stored');

      // ── Second turn reuses the conversation and remembers it ──────────
      const second = await replies.handle({
        hotelSlug: slug,
        message: 'Can I bring my dog?',
        sessionId: first.sessionId,
        clientMessageId: 'msg-2',
      });

      assert(second.reply?.toLowerCase().includes('pets'), `pets fact used: ${second.reply}`);
      assertEqual(second.conversationId, first.conversationId, 'conversation reused');
      assertEqual(second.intent, 'policy', 'policy intent');

      conversation = await conversations.findById(first.conversationId);
      assertEqual(conversation?.messages.length, 4, 'four inline turns');
      assertEqual(
        (await messages.listByConversation(first.conversationId)).length,
        4,
        'four durable messages',
      );

      // ── Replay is free and does not duplicate ─────────────────────────
      const replay = await replies.handle({
        hotelSlug: slug,
        message: 'Can I bring my dog?',
        sessionId: first.sessionId,
        clientMessageId: 'msg-2',
      });

      assertEqual(replay.replayed, true, 'replay flagged');
      assertEqual(replay.reply, second.reply, 'same reply returned');
      assertEqual(
        (await messages.listByConversation(first.conversationId)).length,
        4,
        'no extra messages',
      );
      conversation = await conversations.findById(first.conversationId);
      assertEqual(conversation?.messages.length, 4, 'no extra inline turns');

      // ── A human handoff pauses the bot but still stores the message ───
      await conversations.setBotPaused(first.conversationId, true);

      const paused = await replies.handle({
        hotelSlug: slug,
        message: 'Hello? Is anyone there?',
        sessionId: first.sessionId,
        clientMessageId: 'msg-3',
      });

      assertEqual(paused.awaitingStaff, true, 'paused conversation awaits staff');
      assertEqual(paused.reply, null, 'no generated reply while paused');
      assertEqual(
        (await messages.listByConversation(first.conversationId)).length,
        5,
        'inbound stored while paused',
      );

      // ── Unknown and inactive hotels are invisible ─────────────────────
      let notFound = false;
      try {
        await replies.handle({ hotelSlug: `${slug}-missing`, message: 'Hello' });
      } catch (error) {
        notFound = error instanceof NotFoundException;
      }
      assert(notFound, 'unknown hotel is 404');

      await hotels.update(hotel.id, { status: 'suspended' });
      notFound = false;
      try {
        await replies.handle({ hotelSlug: slug, message: 'Hello' });
      } catch (error) {
        notFound = error instanceof NotFoundException;
      }
      assert(notFound, 'inactive hotel is 404');
    } finally {
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
      await knowledge.deleteHotelData(hotel.id);
    }
  },
};
