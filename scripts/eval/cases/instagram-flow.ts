import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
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
  MemberRepository,
  OrganizationRepository,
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
import { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { HotelSecretRepository } from '../../../src/prisma/mongo/repositories/hotel-secret.repository';
import { MetaAppService } from '../../../src/hotels/meta-app.service';
import { InstagramTokenExpiryService } from '../../../src/instagram/token-expiry.service';
import { WindowClosedError } from '../../../src/jobs/errors';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { ChannelSendService } from '../../../src/channels/send.service';
import { sendJobSchema } from '../../../src/channels/jobs';
import { BookingService } from '../../../src/booking/booking.service';
import { MailService } from '../../../src/mail/mail.service';
import { InstagramChannelAdapter } from '../../../src/instagram/adapter';
import {
  INSTAGRAM_SEND_JOB,
  instagramToInboundTurn,
  type InstagramInboundJobPayload,
} from '../../../src/instagram/jobs';
import type { OutboundInteractive } from '../../../src/channels/channel.types';
import {
  InstagramApiError,
  instagramMessagePayload,
  type InstagramCall,
  type InstagramProfile,
  type InstagramTransport,
} from '../../../src/instagram/transport';
import { assert, assertEqual } from '../assert';

/**
 * Instagram DM pipeline against real MongoDB and Postgres, with a fake
 * Instagram transport and deterministic model/embeddings.
 */

class FakeInstagramTransport implements InstagramTransport {
  readonly sent: Array<{
    to: string;
    body: string;
    mid: string;
    interactive?: OutboundInteractive;
  }> = [];
  /** Reject the next interactive send with this Graph error code (then clear). */
  rejectInteractive: number | null = null;
  readonly actions: string[] = [];
  /** Fail the send with this 1-based index once (a network blip). */
  failOnSend: number | null = null;
  private attempts = 0;

  sendText(call: InstagramCall, body: string): Promise<string | null> {
    this.attempts += 1;
    if (this.failOnSend === this.attempts) {
      this.failOnSend = null;
      return Promise.reject(new Error('simulated network failure'));
    }
    const mid = `mid.fake.${this.sent.length + 1}`;
    this.sent.push({ to: call.to, body, mid });
    return Promise.resolve(mid);
  }

  sendInteractive(call: InstagramCall, message: OutboundInteractive): Promise<string | null> {
    if (this.rejectInteractive !== null) {
      const code = this.rejectInteractive;
      this.rejectInteractive = null;
      return Promise.reject(new InstagramApiError('Invalid parameter', 400, code));
    }
    // Same shape the real transport would post; throws for kinds Instagram lacks.
    instagramMessagePayload(message);
    const mid = `mid.fake.${this.sent.length + 1}`;
    this.sent.push({ to: call.to, body: message.body, mid, interactive: message });
    return Promise.resolve(mid);
  }

  senderAction(_call: InstagramCall, action: 'mark_seen' | 'typing_on'): Promise<void> {
    this.actions.push(action);
    return Promise.resolve();
  }

  profile(): Promise<InstagramProfile | null> {
    return Promise.resolve({ name: 'Eval Guest', username: 'eval.guest' });
  }
}

const POOL = `# Pool

The rooftop pool is open from 7:00 am to 9:00 pm. Towels are provided.`;

const HOTEL_DEFAULTS = {
  timezone: 'Asia/Kolkata',
  persona: {
    agentName: 'Asha',
    tone: 'warm and concise',
    greeting: null,
    signOff: null,
    welcomeImageUrl: null,
    defaultLocale: 'en',
    locales: ['en'],
    useEmoji: false,
  },
  provider: { type: 'none', defaultRoomId: null, showPrices: false },
  address: {
    line1: null,
    line2: null,
    city: 'Goa',
    state: null,
    pincode: null,
    country: 'India',
    mapsUrl: null,
    latitude: null,
    longitude: null,
  },
  contact: { phone: null, whatsapp: null, email: null, website: null },
};

export const instagramFlowCase = {
  name: 'instagram-flow',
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
    const transport = new FakeInstagramTransport();
    const secrets = {
      instagram: () =>
        Promise.resolve({ token: 'eval-ig-token', expiresAt: null, neverExpires: true }),
    } as unknown as HotelSecretService;
    const adapters = new ChannelAdapterRegistry();
    adapters.register(new InstagramChannelAdapter(transport, secrets));
    const sendService = new ChannelSendService(messages, conversations, hotels, adapters);
    const inboundService = new ChannelInboundService(
      hotels,
      conversations,
      messages,
      leads,
      new KnowledgeGapRepository(),
      new WebhookEventRepository(),
      outbound,
      turns,
      adapters,
    );
    const controller = new ConversationsController(
      conversations,
      messages,
      new MemberRepository(),
      outbound,
      new AuditLogRepository(),
    );

    const stamp = Date.now();
    const slug = `ig-eval-${stamp}`;
    const accountId = `1784${stamp}`;
    const guest = `555${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Instagram Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Instagram Eval Hotel',
      ...HOTEL_DEFAULTS,
      channel: {
        whatsappEnabled: false,
        whatsappDisplayName: null,
        whatsappPhoneNumberId: null,
        instagramEnabled: true,
        instagramAccountId: accountId,
        instagramUsername: 'eval.hotel',
      },
    });

    const dm = (
      mid: string,
      kind: InstagramInboundJobPayload['kind'],
      text: string | null,
    ): InstagramInboundJobPayload => ({
      hotelId: hotel.id,
      accountId,
      userId: guest,
      mid,
      receivedAt: new Date().toISOString(),
      kind,
      text,
      mediaType: kind === 'media' ? 'image' : null,
      rawType: kind === 'story' ? 'story_mention' : kind,
    });
    const handle = (payload: InstagramInboundJobPayload) =>
      inboundService.handle(instagramToInboundTurn(payload));

    const hotelJobs = async () =>
      (await jobs.listDue(100)).filter(
        (job) =>
          job.type === INSTAGRAM_SEND_JOB &&
          (job.payload as { hotelId?: string }).hotelId === hotel.id,
      );
    const deliverAll = async () => {
      for (const job of await hotelJobs()) {
        await sendService.handle(sendJobSchema.parse(job.payload));
        await jobs.complete(job.id);
      }
    };

    try {
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'amenities',
        externalKey: 'pool',
        title: 'Pool',
        body: POOL,
      });

      // ── A text DM is answered over Instagram ───────────────────────────
      await handle(dm(`mid.${stamp}.1`, 'text', 'When is the pool open?'));
      const conversation = await conversations.findByChannelIdentity(hotel.id, 'instagram', guest);
      assert(conversation, 'instagram conversation created');
      assertEqual(conversation.contact.username, 'eval.guest', 'username from profile lookup');
      assertEqual(conversation.contact.phone ?? null, null, 'no phone on Instagram');

      const lead = await leads.findByConversation(conversation.id);
      assertEqual(lead?.source, 'instagram', 'lead source is instagram');
      assertEqual(lead?.username, 'eval.guest', 'lead keeps the handle');
      assertEqual(lead?.phone ?? null, null, 'lead has no phone');

      assertEqual((await hotelJobs()).length, 1, 'one instagram send job queued');
      await deliverAll();
      assertEqual(transport.sent.length, 1, 'one Instagram send');
      assertEqual(transport.sent[0].to, guest, 'sent to the guest IGSID');
      assert(transport.sent[0].body.includes('7:00 am'), `pool answer: ${transport.sent[0].body}`);
      assertEqual(transport.actions.join(','), 'mark_seen,typing_on', 'seen + typing shown');

      // ── Duplicate delivery is ignored ──────────────────────────────────
      await handle(dm(`mid.${stamp}.1`, 'text', 'When is the pool open?'));
      assertEqual((await hotelJobs()).length, 0, 'duplicate mid queues nothing');

      // ── An echo of our own send does not pause the bot ─────────────────
      await handle(dm(transport.sent[0].mid, 'echo', transport.sent[0].body));
      let current = await conversations.findById(conversation.id);
      assertEqual(current?.botPaused, false, 'own echo (by mid) ignored');
      await handle(dm(`mid.${stamp}.echo-race`, 'echo', transport.sent[0].body));
      current = await conversations.findById(conversation.id);
      assertEqual(current?.botPaused, false, 'own echo (by recent text) ignored');

      // ── Media gets the fixed reply; stories get nothing ────────────────
      await handle(dm(`mid.${stamp}.media`, 'media', null));
      await deliverAll();
      assert(transport.sent[1]?.body.includes('only read text'), 'media → text-only line');
      await handle(dm(`mid.${stamp}.story`, 'story', null));
      assertEqual((await hotelJobs()).length, 0, 'story mention not answered');
      const stored = await messages.listByConversation(conversation.id);
      assert(
        stored.some((message) => message.type === 'story'),
        'story mention stored for staff',
      );

      // ── A long reply goes out in parts and resumes after a failure ─────
      // ~420 chars each: two paragraphs fit in one 1000-char part, so six make three parts.
      const paragraph = 'The spa offers massages and facials every day. '.repeat(9).trim();
      const long = Array.from({ length: 6 }, () => paragraph).join('\n\n');
      const { messageId: longId } = await outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        channel: 'instagram',
        text: long,
      });
      const before = transport.sent.length;
      // No send has failed yet, so attempts == sent; the 2nd part's attempt fails once.
      transport.failOnSend = transport.sent.length + 2;
      const [longJob] = await hotelJobs();
      let failed = false;
      try {
        await sendService.handle(sendJobSchema.parse(longJob.payload));
      } catch {
        failed = true;
      }
      assert(failed, 'second part failed once');
      assertEqual(transport.sent.length - before, 1, 'first part delivered before the failure');
      await sendService.handle(sendJobSchema.parse(longJob.payload));
      await jobs.complete(longJob.id);
      const longParts = transport.sent.slice(before);
      assertEqual(longParts.length, 3, 'three parts in total, none repeated');
      assert(
        longParts.every((part) => part.body.length <= 1000),
        'parts within 1000 chars',
      );
      const longMessage = await messages.findById(longId);
      assertEqual(longMessage?.providerMessageIds.length, 3, 'all part ids recorded');
      assertEqual(longMessage?.providerMessageId, longParts[0].mid, 'first part id is primary');

      // Echo of the last part is recognised as ours.
      await handle(dm(longParts[2].mid, 'echo', longParts[2].body));
      current = await conversations.findById(conversation.id);
      assertEqual(current?.botPaused, false, 'echo of a split part ignored');

      // ── A later question from a known guest shows typing too ──────────
      transport.actions.length = 0;
      await handle(dm(`mid.${stamp}.later`, 'text', 'When is the pool open?'));
      await deliverAll();
      assertEqual(transport.actions.join(','), 'mark_seen,typing_on', 'typing on a later question');

      // ── Staff typing in the Instagram app pauses the bot ───────────────
      await handle(dm(`mid.${stamp}.staff`, 'echo', 'Hi, Riya here from the front desk!'));
      current = await conversations.findById(conversation.id);
      assertEqual(current?.botPaused, true, 'staff app reply pauses the bot');
      const staffMessage = (await messages.listByConversation(conversation.id)).find(
        (message) => message.text === 'Hi, Riya here from the front desk!',
      );
      assertEqual(staffMessage?.role, 'staff', 'stored as a staff message');

      await handle(dm(`mid.${stamp}.after-staff`, 'text', 'Thanks Riya'));
      assertEqual((await hotelJobs()).length, 0, 'bot silent while staff own the chat');

      // ── Staff reply from the inbox goes out over Instagram ─────────────
      const actor = {
        userId: 'eval-staff',
        platformAdmin: false,
        memberships: [{ hotelId: hotel.id, role: 'owner' as const }],
      };
      const reply = await controller.reply(hotel, actor, conversation.id, {
        text: 'Your room is ready.',
      });
      assertEqual(reply.queued, true, 'inbox reply queued');
      await deliverAll();
      assertEqual(transport.sent.at(-1)?.body, 'Your room is ready.', 'inbox reply sent over IG');

      // ── The 24h window applies ─────────────────────────────────────────
      await conversations.update(conversation.id, {
        serviceWindowEndsAt: new Date(Date.now() - 60_000),
      });
      await outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        channel: 'instagram',
        text: 'Still there?',
      });
      const [lateJob] = await hotelJobs();
      let closed: unknown = null;
      try {
        await sendService.handle(sendJobSchema.parse(lateJob.payload));
      } catch (error) {
        closed = error;
      }
      assert(closed instanceof WindowClosedError, 'closed window refuses the send');
      await jobs.complete(lateJob.id);

      // ── Token expiry check: warns, records the date, never touches the token ──
      const realSecrets = new HotelSecretService(new HotelSecretRepository(), config);
      await realSecrets.setInstagram({
        hotelId: hotel.id,
        token: 'eval-unified-token',
        expiresAt: null,
        neverExpires: false,
      });
      // Only the eval hotel is listed, so real hotels' rows are never read or written.
      const onlyEvalHotel = {
        listInstagram: () => Promise.resolve([{ hotelId: hotel.id }]),
      } as unknown as HotelSecretRepository;
      const expiry = new InstagramTokenExpiryService(
        config,
        realSecrets,
        onlyEvalHotel,
        new MetaAppService(new HotelSecretRepository(), config),
      );
      const soon = new Date(Date.now() + 3 * 24 * 60 * 60 * 1_000);
      const seen: string[] = [];
      const expiring = await expiry.checkAll((token) => {
        seen.push(token);
        return Promise.resolve({
          valid: true,
          expiresAt: soon,
          neverExpires: false,
          scopes: [],
          error: null,
        });
      });
      assertEqual(seen.join(','), 'eval-unified-token', 'expiry check inspects the stored token');
      assertEqual(expiring.warnings, 1, 'a token with 3 days left warns');
      const afterCheck = await realSecrets.instagram(hotel.id);
      assertEqual(afterCheck?.token, 'eval-unified-token', 'expiry check never rewrites the token');
      assertEqual(afterCheck?.expiresAt?.getTime(), soon.getTime(), 'expiry date recorded');

      const never = await expiry.checkAll(() =>
        Promise.resolve({
          valid: true,
          expiresAt: null,
          neverExpires: true,
          scopes: [],
          error: null,
        }),
      );
      assertEqual(never.warnings, 0, 'a never-expiring token does not warn');
      assertEqual((await realSecrets.instagram(hotel.id))?.neverExpires, true, 'never flag stored');

      console.log(
        '  DM → turn → send, echoes, stories, split resume, staff takeover and token expiry verified',
      );
    } finally {
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.lead.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.knowledgeGap.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.auditLog.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.hotelSecret.deleteMany({ where: { hotelId: hotel.id } });
      const leftover = await mongoClient.outboxJob.findMany({
        where: { type: INSTAGRAM_SEND_JOB, status: 'pending' },
      });
      const ids = leftover
        .filter((job) => (job.payload as { hotelId?: string }).hotelId === hotel.id)
        .map((job) => job.id);
      if (ids.length) await mongoClient.outboxJob.deleteMany({ where: { id: { in: ids } } });
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
      await knowledge.deleteHotelData(hotel.id);
    }
  },
};
