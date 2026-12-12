import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import type { OutboundInteractive } from '../../../src/channels/channel.types';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { planInteractive } from '../../../src/channels/interactive';
import { sendJobSchema } from '../../../src/channels/jobs';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { ChannelSendService } from '../../../src/channels/send.service';
import { ConfigService } from '../../../src/config/config.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import type { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import {
  INSTAGRAM_INTERACTIVE_LIMITS,
  InstagramChannelAdapter,
} from '../../../src/instagram/adapter';
import {
  INSTAGRAM_SEND_JOB,
  instagramInboundJobSchema,
  instagramToInboundTurn,
  type InstagramInboundJobPayload,
} from '../../../src/instagram/jobs';
import { parseInstagramWebhook } from '../../../src/instagram/payload';
import {
  InstagramApiError,
  instagramMessagePayload,
  type InstagramCall,
  type InstagramProfile,
  type InstagramTransport,
} from '../../../src/instagram/transport';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type {
  CompletionRequest,
  CompletionResult,
  ModelService,
} from '../../../src/llm/model.service';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import {
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import type { BookingService } from '../../../src/booking/booking.service';
import { assert, assertEqual } from '../assert';

/**
 * Interactive replies on Instagram: quick-reply chips for choices, a link
 * button for the hotel's website, taps resolved to the offered value, the
 * plain-text fallback, and no WhatsApp Flow wording in Instagram prompts.
 */

const WEBSITE = 'https://ig-hotel.example/stay';

class FakeTransport implements InstagramTransport {
  readonly sent: Array<{ body: string; mid: string; interactive?: OutboundInteractive }> = [];
  rejectInteractive: number | null = null;

  sendText(_call: InstagramCall, body: string): Promise<string | null> {
    const mid = `mid.ig.${this.sent.length + 1}`;
    this.sent.push({ body, mid });
    return Promise.resolve(mid);
  }

  sendInteractive(_call: InstagramCall, message: OutboundInteractive): Promise<string | null> {
    if (this.rejectInteractive !== null) {
      const code = this.rejectInteractive;
      this.rejectInteractive = null;
      return Promise.reject(new InstagramApiError('Invalid parameter', 400, code));
    }
    instagramMessagePayload(message);
    const mid = `mid.ig.${this.sent.length + 1}`;
    this.sent.push({ body: message.body, mid, interactive: message });
    return Promise.resolve(mid);
  }

  senderAction(): Promise<void> {
    return Promise.resolve();
  }

  profile(): Promise<InstagramProfile | null> {
    return Promise.resolve({ name: 'IG Guest', username: 'ig.guest' });
  }
}

/** Plays back prepared decisions and records each prompt. */
class ScriptedModel {
  readonly requests: CompletionRequest[] = [];
  constructor(private readonly queue: Array<Record<string, unknown>>) {}

  complete(request: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (!next) return Promise.reject(new Error('Scripted model ran out of replies'));
    return Promise.resolve({
      text: JSON.stringify(next),
      provider: 'fake',
      model: 'scripted-ig',
      latencyMs: 1,
      fallbacks: 0,
    });
  }
}

function decision(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    intent: 'rooms',
    confidence: 0.9,
    needsHuman: false,
    handoffReason: null,
    askedQuestion: null,
    booking: null,
    options: [],
    cta: null,
    flow: null,
    ...extra,
  };
}

export const instagramInteractiveCase = {
  name: 'instagram-interactive',
  async run(): Promise<void> {
    // ── Planner with Instagram's limits ──────────────────────────────────
    const limits = INSTAGRAM_INTERACTIVE_LIMITS;
    const five = planInteractive({
      body: 'Which room?',
      limits,
      options: ['Deluxe', 'Suite', 'Family', 'Villa', 'Cottage'].map((title) => ({ title })),
    });
    assertEqual(five?.kind, 'buttons', 'five options become quick replies, not a list');
    assertEqual(five?.kind === 'buttons' ? five.options.length : 0, 5, 'all five kept');

    const many = planInteractive({
      body: 'Pick one',
      limits,
      options: Array.from({ length: 14 }, (_, index) => ({ title: `Option ${index + 1}` })),
    });
    assertEqual(many?.kind === 'buttons' ? many.options.length : 0, 13, 'capped at 13 chips');

    const long = planInteractive({
      body: 'Which room?',
      limits,
      options: [{ title: 'Deluxe' }, { title: 'Premium Garden View Suite' }],
    });
    assertEqual(
      long?.kind === 'buttons' ? long.options.length : 0,
      1,
      'a title over 20 chars is dropped',
    );

    const link = planInteractive({
      body: 'See our rooms online.',
      limits,
      cta: { label: 'Visit website', url: WEBSITE },
      allowedUrls: [WEBSITE],
    });
    assertEqual(link?.kind, 'cta_url', 'website link becomes a button');

    const longLink = planInteractive({
      body: 'x'.repeat(700),
      limits,
      cta: { label: 'Visit website', url: WEBSITE },
      allowedUrls: [WEBSITE],
      options: [{ title: 'Rooms' }],
    });
    assertEqual(longLink?.kind, 'buttons', 'a link body over 640 chars falls back to chips');

    // ── Graph payloads ───────────────────────────────────────────────────
    const chips = instagramMessagePayload({
      kind: 'buttons',
      body: 'Which room?',
      options: [
        { id: 'o1', title: 'Deluxe', value: 'Tell me about Deluxe' },
        { id: 'o2', title: 'Suite', value: 'Tell me about the Suite' },
      ],
    }) as {
      text: string;
      quick_replies: Array<{ content_type: string; title: string; payload: string }>;
    };
    assertEqual(chips.text, 'Which room?', 'chip message text');
    assertEqual(chips.quick_replies.length, 2, 'two chips');
    assertEqual(chips.quick_replies[1].payload, 'o2', 'chip payload is the option id');
    assertEqual(chips.quick_replies[0].content_type, 'text', 'text chips');

    const button = instagramMessagePayload({
      kind: 'cta_url',
      body: 'See our rooms online.',
      cta: { label: 'Visit website', url: WEBSITE },
    }) as {
      attachment: {
        type: string;
        payload: {
          template_type: string;
          text: string;
          buttons: Array<{ type: string; url: string; title: string }>;
        };
      };
    };
    assertEqual(button.attachment.payload.template_type, 'button', 'button template');
    assertEqual(button.attachment.payload.buttons[0].type, 'web_url', 'link button');
    assertEqual(button.attachment.payload.buttons[0].url, WEBSITE, 'link url');

    let threw = false;
    try {
      instagramMessagePayload({ kind: 'list', body: 'x', buttonLabel: 'Options', options: [] });
    } catch {
      threw = true;
    }
    assert(threw, 'a list is refused');

    // ── Webhook: a tapped chip carries its payload ───────────────────────
    const parsed = parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: 'acct',
          messaging: [
            {
              sender: { id: 'guest' },
              recipient: { id: 'acct' },
              timestamp: 1_765_000_000_000,
              message: { mid: 'm1', text: 'Suite', quick_reply: { payload: 'o2' } },
            },
            {
              sender: { id: 'guest' },
              recipient: { id: 'acct' },
              timestamp: 1_765_000_000_001,
              message: { mid: 'm2', text: 'plain' },
            },
          ],
        },
      ],
    });
    assertEqual(parsed.messages[0].choiceId, 'o2', 'quick reply payload read');
    assertEqual(parsed.messages[0].text, 'Suite', 'chip title kept as text');
    assertEqual(parsed.messages[1].choiceId, null, 'typed message has no choice');
    const oldJob = instagramInboundJobSchema.parse({
      hotelId: 'h',
      accountId: 'a',
      userId: 'u',
      mid: 'm',
      receivedAt: new Date().toISOString(),
      kind: 'text',
      text: 'hi',
      mediaType: null,
      rawType: 'text',
    });
    assertEqual(
      instagramToInboundTurn(oldJob).choiceId,
      null,
      'jobs queued before chips still parse',
    );

    // ── End to end ───────────────────────────────────────────────────────
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  end-to-end skipped: MONGODB_URL is not set');
      return;
    }
    process.env.EMBEDDING_PROVIDER = 'fake';

    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const leads = new LeadRepository();
    const jobs = new OutboxJobRepository();

    const model = new ScriptedModel([
      decision({
        reply: 'We have a Deluxe room and a Suite. Which one would you like?',
        options: [
          { title: 'Deluxe room', value: 'Tell me about the Deluxe room' },
          { title: 'Suite', value: 'Tell me about the Suite' },
        ],
      }),
      decision({ reply: 'The Suite has a private balcony.' }),
      decision({
        reply: 'You can see photos on our website.',
        cta: { label: 'Visit website', url: WEBSITE },
      }),
      decision({
        reply: 'Would you like breakfast included?',
        options: [{ title: 'Yes' }, { title: 'No' }],
      }),
      decision({ reply: 'Happy to help you book.', flow: { cta: 'Book now' } }),
    ]);

    const turns = new ConversationTurnService(
      conversations,
      messages,
      new RetrievalService(new KnowledgeRepository(), embeddings),
      model as unknown as ModelService,
      { capture: () => Promise.resolve(null) } as unknown as BookingService,
    );
    const transport = new FakeTransport();
    const secrets = {
      instagram: () => Promise.resolve({ token: 'ig-token', expiresAt: null, neverExpires: true }),
    } as unknown as HotelSecretService;
    const adapters = new ChannelAdapterRegistry();
    adapters.register(new InstagramChannelAdapter(transport, secrets));
    const sendService = new ChannelSendService(messages, conversations, hotels, adapters);
    const inbound = new ChannelInboundService(
      hotels,
      conversations,
      messages,
      leads,
      new KnowledgeGapRepository(),
      new WebhookEventRepository(),
      new ChannelOutboundService(messages, conversations, jobs),
      turns,
      adapters,
    );

    const stamp = Date.now();
    const slug = `ig-int-${stamp}`;
    const accountId = `1785${stamp}`;
    const guest = `556${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'IG Interactive Eval',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'IG Interactive Hotel',
      timezone: 'Asia/Kolkata',
      persona: {
        agentName: 'Asha',
        tone: 'warm',
        greeting: null,
        signOff: null,
        welcomeImageUrl: null,
        defaultLocale: 'en',
        locales: ['en'],
        useEmoji: false,
      },
      provider: { type: 'none', defaultRoomId: null, showPrices: false },
      contact: { phone: null, whatsapp: null, email: null, website: WEBSITE },
      channel: {
        whatsappEnabled: false,
        whatsappDisplayName: null,
        whatsappPhoneNumberId: null,
        instagramEnabled: true,
        instagramAccountId: accountId,
        instagramUsername: 'ig.hotel',
      },
    });

    let seq = 0;
    const dm = (text: string, choiceId: string | null = null): InstagramInboundJobPayload => ({
      hotelId: hotel.id,
      accountId,
      userId: guest,
      mid: `mid.in.${stamp}.${(seq += 1)}`,
      receivedAt: new Date().toISOString(),
      kind: 'text',
      text,
      mediaType: null,
      rawType: 'text',
      choiceId,
    });
    const deliverAll = async () => {
      const due = (await jobs.listDue(100)).filter(
        (job) =>
          job.type === INSTAGRAM_SEND_JOB &&
          (job.payload as { hotelId?: string }).hotelId === hotel.id,
      );
      for (const job of due) {
        await sendService.handle(sendJobSchema.parse(job.payload));
        await jobs.complete(job.id);
      }
    };
    const say = async (text: string, choiceId: string | null = null) => {
      await inbound.handle(instagramToInboundTurn(dm(text, choiceId)));
      await deliverAll();
      return transport.sent.at(-1);
    };

    try {
      // Choices → quick replies, offered options stored.
      const offered = await say('What rooms do you have?');
      const firstPrompt = model.requests[0].system;
      assert(firstPrompt.includes('INTERACTIVE REPLIES'), 'Instagram prompt offers choices');
      assert(!firstPrompt.includes('set "flow"'), 'no WhatsApp Flow instruction on Instagram');
      assertEqual(offered?.interactive?.kind, 'buttons', 'choices sent as quick replies');
      const conversation = await conversations.findByChannelIdentity(hotel.id, 'instagram', guest);
      assert(conversation, 'conversation created');
      const stored = (await messages.listByConversation(conversation.id)).find(
        (message) => message.providerMessageId === offered?.mid,
      );
      const storedOptions = (stored?.payload as { interactive?: { options?: unknown[] } })
        ?.interactive?.options;
      assertEqual(storedOptions?.length, 2, 'offered options stored with the message');

      // Tap a chip → the option's value is what the model sees.
      const answer = await say('Suite', 'o2');
      assertEqual(
        model.requests[1].messages.at(-1)?.content,
        'Tell me about the Suite',
        'tap resolved to the offered value',
      );
      assertEqual(answer?.body, 'The Suite has a private balcony.', 'tap answered');
      const tap = (await messages.listByConversation(conversation.id)).find(
        (message) => message.role === 'guest' && message.text === 'Tell me about the Suite',
      );
      assertEqual(
        (tap?.payload as { choice?: { title?: string } })?.choice?.title,
        'Suite',
        'raw chip title kept for the inbox',
      );

      // Website → link button.
      const linkSent = await say('Do you have a website?');
      assertEqual(linkSent?.interactive?.kind, 'cta_url', 'website sent as a link button');

      // Instagram rejects the chips → the same text goes out plain.
      transport.rejectInteractive = 100;
      const fallback = await say('Is breakfast included?');
      assertEqual(fallback?.interactive, undefined, 'rejected chips fall back to text');
      assertEqual(
        fallback?.body,
        'Would you like breakfast included?',
        'fallback text is the reply',
      );

      // A Flow proposal cannot be shown on Instagram → plain text.
      const flowReply = await say('I want to book');
      assertEqual(flowReply?.interactive, undefined, 'a Flow proposal goes out as text');
    } finally {
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.lead.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.knowledgeGap.deleteMany({ where: { hotelId: hotel.id } });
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
    }
  },
};
