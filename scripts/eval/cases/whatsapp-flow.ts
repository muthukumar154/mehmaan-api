import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
// Brings Express's request augmentation into the ts-node program; without it
// the controller's decorators fail type-checking outside `tsc`.
import '../../../src/auth/request-context';
import { ConfigService } from '../../../src/config/config.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { ModelService } from '../../../src/llm/model.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import { ConversationsController } from '../../../src/conversations/conversations.controller';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { InquiryRepository } from '../../../src/prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import {
  OrganizationRepository,
  MemberRepository,
} from '../../../src/prisma/mongo/repositories/organization.repository';
import {
  AuditLogRepository,
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import {
  EmailOutboxRepository,
  OutboxJobRepository,
} from '../../../src/prisma/mongo/repositories/outbox.repository';
import type { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { WindowClosedError } from '../../../src/jobs/errors';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { ChannelSendService } from '../../../src/channels/send.service';
import { BookingService } from '../../../src/booking/booking.service';
import { MailService } from '../../../src/mail/mail.service';
import { WhatsAppChannelAdapter } from '../../../src/whatsapp/adapter';
import {
  WHATSAPP_SEND_JOB,
  sendJobSchema,
  toInboundTurn,
  type InboundJobPayload,
} from '../../../src/whatsapp/jobs';
import type {
  SendInteractiveInput,
  SendTextInput,
  SendTextResult,
  TypingIndicatorInput,
  WhatsAppTransport,
} from '../../../src/whatsapp/transport';
import { assert, assertEqual } from '../assert';

/**
 * WhatsApp turn pipeline against real MongoDB and Postgres, with a fake Meta
 * transport and deterministic model/embeddings.
 *
 * It covers the failure modes that cost real money or trust: duplicate
 * delivery, replying outside the 24h window, media spam, opt-out, staff
 * takeover and the bot waking up again after a resolve.
 */

class FakeTransport implements WhatsAppTransport {
  readonly sent: Array<SendTextInput & { providerMessageId: string }> = [];
  readonly interactive: Array<SendInteractiveInput & { providerMessageId: string }> = [];

  sendText(input: SendTextInput): Promise<SendTextResult> {
    const providerMessageId = `wamid.fake.${this.sent.length + 1}`;
    this.sent.push({ ...input, providerMessageId });
    return Promise.resolve({ providerMessageId });
  }

  sendInteractive(input: SendInteractiveInput): Promise<SendTextResult> {
    const providerMessageId = `wamid.fake.i${this.interactive.length + 1}`;
    this.interactive.push({ ...input, providerMessageId });
    return Promise.resolve({ providerMessageId });
  }

  readonly typing: TypingIndicatorInput[] = [];

  showTyping(input: TypingIndicatorInput): Promise<void> {
    this.typing.push(input);
    return Promise.resolve();
  }
}

const BREAKFAST = `# Breakfast

Breakfast is served from 7:00 am to 10:30 am in the courtyard restaurant.`;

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
    whatsappPhoneNumberId: 'pnid-eval',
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

function inbound(
  hotelId: string,
  waId: string,
  waMessageId: string,
  text: string | null,
  kind: 'text' | 'media' = 'text',
): InboundJobPayload {
  return {
    hotelId,
    phoneNumberId: 'pnid-eval',
    waId,
    waMessageId,
    receivedAt: new Date().toISOString(),
    kind,
    text: kind === 'text' ? text : null,
    mediaType: kind === 'media' ? 'image' : null,
    mediaId: kind === 'media' ? 'media-1' : null,
    contactName: 'Eval Guest',
    rawType: kind,
    choiceId: null,
    replyToProviderMessageId: null,
  };
}

export const whatsappFlowCase = {
  name: 'whatsapp-flow',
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
    const leads = new LeadRepository();
    const gaps = new KnowledgeGapRepository();
    const events = new WebhookEventRepository();
    const audit = new AuditLogRepository();
    const jobs = new OutboxJobRepository();

    const turns = new ConversationTurnService(
      conversations,
      messages,
      retrieval,
      models,
      new BookingService(
        new InquiryRepository(),
        conversations,
        leads,
        new MailService(config, new EmailOutboxRepository()),
      ),
    );
    const outbound = new ChannelOutboundService(messages, conversations, jobs);
    const transport = new FakeTransport();
    // Credentials are provisioned and decrypted elsewhere; the eval only needs
    // the send path to see a token.
    const secrets = {
      whatsApp: () => Promise.resolve({ token: 'eval-token', businessAccountId: null }),
    } as unknown as HotelSecretService;
    const adapters = new ChannelAdapterRegistry();
    adapters.register(new WhatsAppChannelAdapter(transport, secrets));
    const sendService = new ChannelSendService(messages, conversations, hotels, adapters);
    const channelInbound = new ChannelInboundService(
      hotels,
      conversations,
      messages,
      leads,
      gaps,
      events,
      outbound,
      turns,
      adapters,
    );
    // The worker maps queued WhatsApp payloads to turns; the eval does the same.
    const inboundService = {
      handle: (payload: InboundJobPayload) => channelInbound.handle(toInboundTurn(payload)),
    };
    const controller = new ConversationsController(
      conversations,
      messages,
      new MemberRepository(),
      outbound,
      audit,
    );

    const stamp = Date.now();
    const slug = `wa-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'WhatsApp Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'WhatsApp Eval Hotel',
      ...HOTEL_DEFAULTS,
    });

    const waId = `9198${String(stamp).slice(-8)}`;
    const conversationIds: string[] = [];

    const hotelJobs = async () => {
      const pending = await jobs.listDue(100);
      return pending.filter(
        (job) =>
          job.type === WHATSAPP_SEND_JOB &&
          (job.payload as { hotelId?: string }).hotelId === hotel.id,
      );
    };

    const deliverAll = async () => {
      for (const job of await hotelJobs()) {
        await sendService.handle(sendJobSchema.parse(job.payload));
        // The worker marks jobs done; the eval drives the service directly.
        await jobs.complete(job.id);
      }
    };

    try {
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'dining',
        externalKey: 'breakfast',
        title: 'Breakfast Menu',
        body: BREAKFAST,
      });

      // ── A normal turn: store, answer, queue, send ─────────────────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.1`, 'What time is breakfast?'),
      );

      const conversation = await conversations.findByChannelIdentity(hotel.id, 'whatsapp', waId);
      assert(conversation, 'conversation created for the guest');
      conversationIds.push(conversation.id);

      const windowEndsAt = conversation.serviceWindowEndsAt;
      assert(windowEndsAt, 'service window recorded');
      assert(
        windowEndsAt.getTime() > Date.now() + 23 * 60 * 60 * 1_000,
        'window is roughly 24h from the inbound message',
      );

      let stored = await messages.listByConversation(conversation.id);
      assertEqual(stored.length, 2, 'inbound and reply stored');
      assertEqual(stored.filter((message) => message.role === 'guest').length, 1, 'one inbound');

      const lead = await leads.findByConversation(conversation.id);
      assert(lead, 'lead created on first inbound');
      assertEqual(lead?.phone, waId, 'lead linked to the guest number');
      assertEqual(lead?.source, 'whatsapp', 'lead source');
      assertEqual(lead?.status, 'new', 'lead status');

      assertEqual((await hotelJobs()).length, 1, 'one send job queued');
      await deliverAll();
      assertEqual(transport.sent.length, 1, 'one WhatsApp send');
      assert(
        transport.sent[0].body.includes('7:00 am'),
        `breakfast answer sent: ${transport.sent[0].body}`,
      );
      assertEqual(transport.sent[0].to, waId, 'sent to the guest id');
      assertEqual(transport.typing.length, 1, 'typing shown once on a first question');

      const agentMessage = stored.find((message) => message.role === 'agent');
      const sentMessage = await messages.findById(agentMessage!.id);
      assertEqual(sentMessage?.providerMessageId, 'wamid.fake.1', 'provider id persisted');

      // ── Meta redelivers the same message id ───────────────────────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.1`, 'What time is breakfast?'),
      );
      stored = await messages.listByConversation(conversation.id);
      assertEqual(stored.length, 2, 'duplicate inbound does not answer twice');
      assertEqual((await hotelJobs()).length, 0, 'duplicate inbound queues nothing');

      // ── Media gets one polite line, never a model call ────────────────
      await inboundService.handle(inbound(hotel.id, waId, `wamid.${stamp}.media`, null, 'media'));
      stored = await messages.listByConversation(conversation.id);
      assertEqual(stored.length, 4, 'media stored and acknowledged');
      const mediaReply = stored.find(
        (message) => message.role === 'agent' && message.text?.includes('only read text'),
      );
      assert(mediaReply, 'media answered with the text-only line');
      await deliverAll();

      // ── Opt-out is honoured and acknowledged once ─────────────────────
      const optOutWaId = `${waId}9`;
      await inboundService.handle(inbound(hotel.id, optOutWaId, `wamid.${stamp}.stop`, 'STOP'));
      const optedOut = await conversations.findByChannelIdentity(hotel.id, 'whatsapp', optOutWaId);
      assert(optedOut, 'opt-out conversation exists');
      conversationIds.push(optedOut.id);
      assertEqual(optedOut?.status, 'opted_out', 'conversation opted out');
      assertEqual(optedOut?.botPaused, true, 'bot silenced after opt-out');

      const optOutMessages = await messages.listByConversation(optedOut.id);
      assertEqual(optOutMessages.length, 2, 'opt-out acknowledged once');
      assert(
        optOutMessages.some((message) => message.text?.includes('will not receive')),
        'goodbye acknowledgement stored',
      );

      // A later message is stored but never answered.
      await inboundService.handle(
        inbound(hotel.id, optOutWaId, `wamid.${stamp}.after-stop`, 'hello again'),
      );
      const afterStop = await messages.listByConversation(optedOut.id);
      assertEqual(afterStop.length, 3, 'post-opt-out message stored silently');

      // ── A paused conversation is stored for staff, not answered ──────
      await conversations.setBotPaused(conversation.id, true);
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.paused`, 'Is anyone there?'),
      );
      const pausedMessages = await messages.listByConversation(conversation.id);
      assertEqual(
        pausedMessages.filter((message) => message.text === 'Is anyone there?').length,
        1,
        'paused inbound stored',
      );
      assertEqual(
        pausedMessages.filter(
          (message) => message.role === 'agent' && message.text?.includes('anyone'),
        ).length,
        0,
        'paused conversation is not auto-answered',
      );
      await conversations.setBotPaused(conversation.id, false);

      // ── The 24h window refuses free-form text ─────────────────────────
      await conversations.update(conversation.id, {
        serviceWindowEndsAt: new Date(Date.now() - 60_000),
      });
      const lateReply = await outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        channel: 'whatsapp',
        text: 'Are you still there?',
      });
      const lateMessageId = lateReply.messageId;
      assertEqual(lateMessageId.length > 0, true, 'late reply stored before the window check');

      let windowError: unknown;
      let lateJobId: string | null = null;
      try {
        const sendJob = (await hotelJobs()).find(
          (job) => (job.payload as { messageId?: string }).messageId === lateMessageId,
        );
        assert(sendJob, 'late send job queued');
        lateJobId = sendJob.id;
        await sendService.handle(sendJobSchema.parse(sendJob.payload));
      } catch (error) {
        windowError = error;
      }
      assert(windowError instanceof WindowClosedError, 'closed window fails permanently');
      assertEqual(transport.sent.length, 2, 'nothing sent outside the window');
      const lateStored = await messages.findById(lateMessageId);
      const lateDelivery = (
        lateStored?.payload as { delivery?: { status?: string; errorCode?: string } }
      )?.delivery;
      assertEqual(lateDelivery?.status, 'failed', 'the refused reply shows as failed in the inbox');
      assertEqual(lateDelivery?.errorCode, 'window_closed', 'with the reason');
      // The real worker would mark this failed; delete it so the rest of the
      // eval is not revisited by a job that is deliberately un-sendable.
      if (lateJobId) await mongoClient.outboxJob.delete({ where: { id: lateJobId } });

      // ── Staff takeover ────────────────────────────────────────────────
      await conversations.update(conversation.id, {
        serviceWindowEndsAt: new Date(Date.now() + 60 * 60 * 1_000),
      });
      const actor = {
        userId: 'eval-staff',
        platformAdmin: false,
        memberships: [{ hotelId: hotel.id, role: 'owner' as const }],
      };

      const staffReply = await controller.reply(hotel, actor, conversation.id, {
        text: 'This is Riya from the front desk.',
      });
      assertEqual(staffReply.queued, true, 'staff reply queued');

      const takenOver = await conversations.findById(conversation.id);
      assertEqual(takenOver?.botPaused, true, 'staff reply pauses the bot');
      assertEqual(takenOver?.status, 'waiting_human', 'conversation waits for staff');
      assertEqual(takenOver?.handoff?.reason, 'staff_reply', 'handoff reason recorded');
      assertEqual(takenOver?.assignedTo, actor.userId, 'conversation assigned to staff');

      await deliverAll();
      assert(
        transport.sent.some((sent) => sent.body.includes('front desk')),
        'staff message delivered through the outbox',
      );

      const resolved = await controller.resolve(
        hotel,
        actor,
        { id: 'eval-user', email: 'staff@eval.local', name: 'Eval Staff' },
        conversation.id,
      );
      assertEqual(resolved.resolved, true, 'conversation resolved');
      const afterResolve = await conversations.findById(conversation.id);
      assertEqual(afterResolve?.status, 'resolved', 'conversation resolved');
      assertEqual(afterResolve?.botPaused, false, 'bot un-paused by resolve');
      assertEqual(afterResolve?.handoff?.requestedAt ?? null, null, 'handoff cleared');

      // ── Staff cannot bypass the window either ────────────────────────
      await conversations.update(conversation.id, {
        serviceWindowEndsAt: new Date(Date.now() - 1_000),
      });
      let conflict: unknown;
      try {
        await controller.reply(hotel, actor, conversation.id, { text: 'Hello?' });
      } catch (error) {
        conflict = error;
      }
      assert(conflict instanceof ConflictException, 'closed window is a 409');
      assert(
        (conflict.getResponse() as { code?: string }).code === 'window_closed',
        '409 carries the window_closed code',
      );

      // ── Unknown or other-hotel conversations look absent ─────────────
      let missing = false;
      try {
        await controller.detail(hotel, randomUUID().replace(/-/g, ''));
      } catch (error) {
        missing = (error as { status?: number }).status === 404;
      }
      assert(missing, 'unknown conversation is 404');

      console.log('  inbound → turn → send, window, opt-out and staff takeover verified');
    } finally {
      for (const id of conversationIds) {
        await mongoClient.message.deleteMany({ where: { conversationId: id } });
        await mongoClient.conversation.delete({ where: { id } }).catch(() => undefined);
      }
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.lead.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.knowledgeGap.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.auditLog.deleteMany({ where: { hotelId: hotel.id } });

      const leftoverJobs = await mongoClient.outboxJob.findMany({
        where: { type: WHATSAPP_SEND_JOB, status: 'pending' },
      });
      const hotelJobIds = leftoverJobs
        .filter((job) => (job.payload as { hotelId?: string }).hotelId === hotel.id)
        .map((job) => job.id);
      if (hotelJobIds.length) {
        await mongoClient.outboxJob.deleteMany({ where: { id: { in: hotelJobIds } } });
      }

      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
      await knowledge.deleteHotelData(hotel.id);
    }
  },
};
