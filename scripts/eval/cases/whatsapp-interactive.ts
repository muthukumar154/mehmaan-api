import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import '../../../src/auth/request-context';
import { ConfigService } from '../../../src/config/config.service';
import { IngestionService } from '../../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type {
  CompletionRequest,
  CompletionResult,
  ModelService,
} from '../../../src/llm/model.service';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { InquiryRepository } from '../../../src/prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import {
  KnowledgeGapRepository,
  WebhookEventRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import {
  EmailOutboxRepository,
  OutboxJobRepository,
} from '../../../src/prisma/mongo/repositories/outbox.repository';
import type { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { ChannelAdapterRegistry } from '../../../src/channels/adapter.registry';
import { ChannelInboundService } from '../../../src/channels/inbound.service';
import { ChannelOutboundService } from '../../../src/channels/outbound.service';
import { ChannelSendService } from '../../../src/channels/send.service';
import {
  planInteractive,
  readCandidates,
  type CandidateOption,
} from '../../../src/channels/interactive';
import type { InteractiveLimits } from '../../../src/channels/channel.types';
import { BookingService } from '../../../src/booking/booking.service';
import { bookingFormSchema, describeBookingForm } from '../../../src/booking/booking-form';
import { BookingFormRecorder } from '../../../src/booking/booking-form.recorder';
import { BookingLinkService } from '../../../src/booking/booking-link.service';
import { BookingLinkRepository } from '../../../src/prisma/mongo/repositories/booking-link.repository';
import { BOOKING_FORM_PROMPT } from '../../../src/channels/inbound.service';
import { BOOK_A_ROOM } from '../../../src/channels/welcome';
import { MailService } from '../../../src/mail/mail.service';
import { WhatsAppChannelAdapter } from '../../../src/whatsapp/adapter';
import {
  WHATSAPP_SEND_JOB,
  sendJobSchema,
  toInboundTurn,
  type InboundJobPayload,
} from '../../../src/whatsapp/jobs';
import {
  buildInteractivePayload,
  WhatsAppApiError,
  type SendInteractiveInput,
  type SendTextInput,
  type SendTextResult,
  type TypingIndicatorInput,
  type WhatsAppTransport,
} from '../../../src/whatsapp/transport';
import { assert, assertEqual } from '../assert';

/**
 * WhatsApp interactive replies: buttons, lists, CTA links and the booking form.
 *
 * The model is scripted and the transport is fake, so the assertions are about
 * our handling of what a model may propose: the planner's limits, the exact
 * Graph payload, resolving a tap against the message that was sent, and a Flow
 * response becoming an enquiry. A rejected interactive send must still answer
 * the guest in text.
 */

const LIMITS: InteractiveLimits = {
  bodyChars: 1_024,
  maxButtons: 3,
  buttonTitleChars: 20,
  maxRows: 10,
  rowTitleChars: 24,
  rowDescriptionChars: 72,
  listButtonChars: 20,
  ctaLabelChars: 20,
};

class FakeTransport implements WhatsAppTransport {
  readonly sent: Array<SendTextInput & { providerMessageId: string }> = [];
  readonly interactive: Array<SendInteractiveInput & { providerMessageId: string }> = [];
  readonly typing: TypingIndicatorInput[] = [];
  /** Set to reject the next interactive send, like Meta does for a bad row. */
  failInteractiveOnce: WhatsAppApiError | null = null;

  sendText(input: SendTextInput): Promise<SendTextResult> {
    const providerMessageId = `wamid.fake.${this.sent.length + 1}`;
    this.sent.push({ ...input, providerMessageId });
    return Promise.resolve({ providerMessageId });
  }

  sendInteractive(input: SendInteractiveInput): Promise<SendTextResult> {
    if (this.failInteractiveOnce) {
      const error = this.failInteractiveOnce;
      this.failInteractiveOnce = null;
      return Promise.reject(error);
    }
    const providerMessageId = `wamid.fake.i${this.interactive.length + 1}`;
    this.interactive.push({ ...input, providerMessageId });
    return Promise.resolve({ providerMessageId });
  }

  showTyping(input: TypingIndicatorInput): Promise<void> {
    this.typing.push(input);
    return Promise.resolve();
  }
}

/** Plays back prepared decisions and remembers the prompt each turn saw. */
class ScriptedModel {
  readonly requests: CompletionRequest[] = [];
  private readonly queue: Array<Record<string, unknown>>;

  constructor(replies: Array<Record<string, unknown>>) {
    this.queue = [...replies];
  }

  complete(request: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (!next) {
      const last = request.messages.at(-1)?.content ?? '';
      throw new Error(`Scripted model ran out of replies (last message: ${last})`);
    }
    return Promise.resolve({
      text: JSON.stringify(next),
      provider: 'fake',
      model: 'scripted-interactive-eval',
      latencyMs: 1,
      fallbacks: 0,
    });
  }

  lastUserMessage(): string {
    return this.requests.at(-1)?.messages.at(-1)?.content ?? '';
  }
}

const ROOMS = `# Rooms

We have a Deluxe room, a Garden Suite, a Family room, a Pool villa and a Penthouse.`;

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
    instagramEnabled: false,
    instagramAccountId: null,
    instagramUsername: null,
  },
  address: {
    line1: null,
    line2: null,
    city: 'Pune',
    state: null,
    pincode: null,
    country: 'India',
    mapsUrl: 'https://maps.example/hotel',
    latitude: null,
    longitude: null,
  },
  contact: {
    phone: null,
    whatsapp: null,
    email: null,
    website: 'https://hotel.example/stay',
  },
};

function decision(input: {
  reply: string;
  intent?: string;
  booking?: Record<string, unknown>;
  options?: CandidateOption[];
  cta?: { label: string; url: string };
  bookingForm?: boolean;
}): Record<string, unknown> {
  return {
    reply: input.reply,
    intent: input.intent ?? 'rooms',
    confidence: 0.9,
    needsHuman: false,
    handoffReason: null,
    askedQuestion: null,
    booking: input.booking ?? {},
    options: input.options ?? [],
    cta: input.cta ?? null,
    bookingForm: input.bookingForm ?? null,
  };
}

function inbound(
  hotelId: string,
  waId: string,
  waMessageId: string,
  text: string | null,
  overrides: Partial<InboundJobPayload> = {},
): InboundJobPayload {
  return {
    hotelId,
    phoneNumberId: 'pnid-eval',
    waId,
    waMessageId,
    receivedAt: new Date().toISOString(),
    kind: 'text',
    text,
    mediaType: null,
    mediaId: null,
    contactName: 'Eval Guest',
    rawType: 'text',
    choiceId: null,
    replyToProviderMessageId: null,
    ...overrides,
  };
}

export const whatsappInteractiveCase = {
  name: 'whatsapp-interactive',
  async run(): Promise<void> {
    // ── pure planner and payload checks ─────────────────────────────────────
    assertEqual(planInteractive({ body: 'Hi', limits: null }), null, 'no limits means text');
    assertEqual(
      planInteractive({ body: 'x'.repeat(1_025), limits: LIMITS, options: [{ title: 'A' }] }),
      null,
      'over-long body falls back to text',
    );

    const buttons = planInteractive({
      body: 'Which room?',
      limits: LIMITS,
      options: [{ title: 'Deluxe room' }, { title: 'Suite', value: 'Tell me about the Suite' }],
    });
    assertEqual(buttons?.kind, 'buttons', 'two short options become buttons');
    assertEqual(buttons?.kind === 'buttons' ? buttons.options.length : 0, 2, 'both buttons kept');
    assertEqual(
      buttons?.kind === 'buttons' ? buttons.options[1].value : '',
      'Tell me about the Suite',
      'explicit value kept',
    );

    const deduped = planInteractive({
      body: 'Which room?',
      limits: LIMITS,
      options: [{ title: 'Spa' }, { title: 'spa' }],
    });
    assertEqual(
      deduped?.kind === 'buttons' ? deduped.options.length : 0,
      1,
      'duplicate titles dropped',
    );

    const list = planInteractive({
      body: 'Choose a room',
      limits: LIMITS,
      options: [
        { title: 'Deluxe room' },
        { title: 'Garden Suite' },
        { title: 'Family room' },
        { title: 'Pool villa' },
        { title: 'Penthouse' },
      ],
    });
    assertEqual(list?.kind, 'list', 'five options become a list');
    assertEqual(list?.kind === 'list' ? list.options.length : 0, 5, 'all rows kept');

    const devanagari = planInteractive({
      body: 'कौन सा कमरा चाहिए?',
      limits: LIMITS,
      options: [{ title: 'Deluxe' }, { title: 'Suite' }, { title: 'Family' }, { title: 'Villa' }],
    });
    assertEqual(
      devanagari?.kind === 'list' ? devanagari.buttonLabel : '',
      'विकल्प',
      'list opener matches the script',
    );

    const longTitle = planInteractive({
      body: 'Choose a room',
      limits: LIMITS,
      options: [
        { title: 'Deluxe room' },
        { title: 'Suite' },
        { title: 'Family room' },
        { title: 'A room name that is far too long to send' },
      ],
    });
    assertEqual(longTitle?.kind, 'buttons', 'an unusable title leaves three buttons');
    assertEqual(
      longTitle?.kind === 'buttons' ? longTitle.options.length : 0,
      3,
      'the long title is dropped, not truncated',
    );

    assertEqual(
      planInteractive({
        body: 'Where is the hotel?',
        limits: LIMITS,
        cta: { label: 'Open maps', url: 'http://maps.example/hotel' },
        allowedUrls: ['https://maps.example/hotel'],
      }),
      null,
      'http CTA is refused',
    );
    assertEqual(
      planInteractive({
        body: 'Where is the hotel?',
        limits: LIMITS,
        cta: { label: 'Open maps', url: 'https://evil.example/hotel' },
        allowedUrls: ['https://maps.example/hotel'],
      }),
      null,
      'CTA to an unapproved host is refused',
    );

    const candidates = readCandidates({
      options: ['Spa', { title: 'Gym', value: 'Gym please' }],
      cta: { label: 'Website', url: 'https://hotel.example/stay' },
    });
    assertEqual(candidates.options.length, 2, 'string and object options both read');
    assertEqual(candidates.cta?.label, 'Website', 'stored CTA read');

    const buttonPayload = buildInteractivePayload('9198', {
      kind: 'buttons',
      body: 'Which room?',
      options: [
        { id: 'o1', title: 'Deluxe', value: 'Deluxe' },
        { id: 'o2', title: 'Suite', value: 'Suite' },
      ],
    });
    const buttonInteractive = buttonPayload.interactive as {
      type: string;
      action: { buttons: Array<{ reply: { id: string } }> };
    };
    assertEqual(buttonInteractive.type, 'button', 'buttons payload type');
    assertEqual(buttonInteractive.action.buttons[1].reply.id, 'o2', 'button ids carried');

    const listPayload = buildInteractivePayload('9198', {
      kind: 'list',
      body: 'Choose a room',
      buttonLabel: 'Options',
      options: [{ id: 'o1', title: 'Deluxe', value: 'Deluxe', description: 'Garden view' }],
    });
    const listInteractive = listPayload.interactive as {
      type: string;
      action: { button: string; sections: Array<{ rows: Array<{ description?: string }> }> };
    };
    assertEqual(listInteractive.type, 'list', 'list payload type');
    assertEqual(listInteractive.action.button, 'Options', 'list opener carried');
    assertEqual(
      listInteractive.action.sections[0].rows[0].description,
      'Garden view',
      'row description carried',
    );

    const ctaPayload = buildInteractivePayload('9198', {
      kind: 'cta_url',
      body: 'Our website',
      cta: { label: 'Visit', url: 'https://hotel.example/stay' },
    });
    const ctaInteractive = ctaPayload.interactive as {
      type: string;
      action: { name: string; parameters: { url: string } };
    };
    assertEqual(ctaInteractive.type, 'cta_url', 'CTA payload type');
    assertEqual(ctaInteractive.action.name, 'cta_url', 'CTA action name');
    assertEqual(ctaInteractive.action.parameters.url, 'https://hotel.example/stay', 'CTA url');

    const FORM = {
      guestName: 'Riya Sharma',
      phone: '+91 98765 43210',
      email: 'Riya@Example.com',
      checkIn: '2027-02-10',
      checkOut: '2027-02-12',
      adults: 2,
      children: 2,
      childAges: [0, 9],
      rooms: 1,
      specialRequests: 'Late check-in',
    };
    const parsedForm = bookingFormSchema.parse(FORM);
    assertEqual(parsedForm.phone, '+919876543210', 'form phone spaces removed');
    assertEqual(parsedForm.email, 'riya@example.com', 'form email lower-cased');
    assert(
      !bookingFormSchema.safeParse({ ...FORM, childAges: [4] }).success,
      'one age per child is required',
    );
    assert(
      !bookingFormSchema.safeParse({ ...FORM, childAges: [4, 18] }).success,
      'child ages stop at 17',
    );
    assert(
      !bookingFormSchema.safeParse({ ...FORM, checkOut: '2027-02-10' }).success,
      'check-out must follow check-in',
    );
    assert(
      !bookingFormSchema.safeParse({ ...FORM, phone: '12345' }).success,
      'short phone rejected',
    );
    assert(
      describeBookingForm(parsedForm).includes('child ages under 1, 9'),
      'form summary lists the child ages',
    );

    // ── end-to-end send, tap and booking form ───────────────────────────────
    if (!process.env.MONGODB_URL?.trim() || !process.env.KB_DATABASE_URL?.trim()) {
      console.log('  skipped database half: MONGODB_URL or KB_DATABASE_URL is not set');
      return;
    }

    process.env.LLM_PROVIDER = 'fake';
    process.env.EMBEDDING_PROVIDER = 'fake';

    const config = new ConfigService();
    const embeddings = new EmbeddingsService(config);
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
    const jobs = new OutboxJobRepository();
    const inquiries = new InquiryRepository();

    const model = new ScriptedModel([
      decision({
        reply: 'We have a Deluxe room and a Suite. Which one would you like?',
        options: [
          { title: 'Deluxe room', value: 'Tell me about the Deluxe room' },
          { title: 'Suite', value: 'Tell me about the Suite' },
        ],
      }),
      decision({ reply: 'The Deluxe room faces the garden.' }),
      decision({
        reply: 'Here are all the room types.',
        options: [
          { title: 'Deluxe room' },
          { title: 'Garden Suite' },
          { title: 'Family room' },
          { title: 'Pool villa' },
          { title: 'Penthouse' },
        ],
      }),
      decision({
        reply: 'You can see photos and details on our website.',
        cta: { label: 'Visit website', url: 'https://hotel.example/stay' },
      }),
      decision({
        reply: 'The spa is on the ground floor, open until 9 pm.',
        cta: { label: 'Spa', url: 'https://evil.example/spa' },
      }),
      decision({
        reply: 'I can take your stay details now.',
        intent: 'booking',
        bookingForm: true,
      }),
      decision({
        reply: 'Would you like to book?',
        options: [{ title: BOOK_A_ROOM.title, value: BOOK_A_ROOM.value }],
      }),
      decision({
        reply: 'Thank you, I have noted your stay. The team will confirm shortly.',
        intent: 'booking',
        booking: {},
      }),
      decision({
        reply: 'We have a seasonal offer for direct bookings.',
        options: [{ title: 'Tell me more', value: 'Tell me about the offer' }],
      }),
    ]);

    const bookings = new BookingService(
      inquiries,
      conversations,
      leads,
      new MailService(config, new EmailOutboxRepository()),
    );
    const bookingLinks = new BookingLinkService(new BookingLinkRepository(), config);
    const turns = new ConversationTurnService(
      conversations,
      messages,
      retrieval,
      model as unknown as ModelService,
      bookings,
      undefined,
      undefined,
      undefined,
      bookingLinks,
    );
    const outbound = new ChannelOutboundService(messages, conversations, jobs);
    const transport = new FakeTransport();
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
      undefined,
      undefined,
      undefined,
      bookingLinks,
      new BookingFormRecorder(bookings, inquiries, leads),
    );
    const inboundService = {
      handle: (payload: InboundJobPayload) => channelInbound.handle(toInboundTurn(payload)),
    };

    const stamp = Date.now();
    const slug = `wa-int-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'WhatsApp Interactive Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'WhatsApp Interactive Eval Hotel',
      ...HOTEL_DEFAULTS,
    });

    const waId = `9197${String(stamp).slice(-8)}`;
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
        await jobs.complete(job.id);
      }
    };

    const lastAgent = async (conversationId: string) => {
      const stored = await messages.listByConversation(conversationId);
      return stored.find((message) => message.role === 'agent');
    };

    try {
      await ingestion.ingest({
        hotelId: hotel.id,
        type: 'rooms',
        externalKey: 'rooms',
        title: 'Rooms',
        body: ROOMS,
      });

      // ── buttons ─────────────────────────────────────────────────────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.rooms`, 'Which rooms do you have?'),
      );
      const conversation = await conversations.findByChannelIdentity(hotel.id, 'whatsapp', waId);
      assert(conversation, 'conversation created');
      conversationIds.push(conversation.id);
      await deliverAll();

      assertEqual(transport.interactive.length, 1, 'buttons sent');
      const firstInteractive = transport.interactive[0];
      assertEqual(firstInteractive.message.kind, 'buttons', 'first interactive is buttons');
      assertEqual(
        firstInteractive.message.kind === 'buttons' ? firstInteractive.message.options.length : 0,
        2,
        'two buttons offered',
      );

      const buttonMessage = await lastAgent(conversation.id);
      assert(buttonMessage, 'agent message stored');
      const buttonPayloadStored = buttonMessage?.payload as {
        interactive?: { kind?: string; options?: Array<{ id: string; value: string }> };
      };
      assertEqual(buttonPayloadStored?.interactive?.kind, 'buttons', 'sent kind stored');
      assertEqual(buttonPayloadStored?.interactive?.options?.length, 2, 'offered options stored');
      assertEqual(
        buttonMessage?.providerMessageId,
        firstInteractive.providerMessageId,
        'interactive provider id stored',
      );

      // ── tapping a button resolves the stored value ──────────────────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.tap`, 'Deluxe room', {
          choiceId: 'o1',
          replyToProviderMessageId: firstInteractive.providerMessageId,
          rawType: 'interactive',
        }),
      );
      const tapStored = await messages.listByConversation(conversation.id);
      const tapInbound = tapStored.find(
        (message) => message.providerMessageId === `wamid.${stamp}.tap`,
      );
      assertEqual(
        tapInbound?.text,
        'Tell me about the Deluxe room',
        'tap resolved to the stored value',
      );
      assertEqual(
        (tapInbound?.payload as { choice?: { title?: string } })?.choice?.title,
        'Deluxe room',
        'raw tap title kept for the inbox',
      );
      assertEqual(
        model.lastUserMessage(),
        'Tell me about the Deluxe room',
        'model saw the resolved value',
      );
      await deliverAll();
      assert(
        transport.sent.some((sent) => sent.body.includes('faces the garden')),
        'tap answered in text',
      );

      // ── five options become a list ──────────────────────────────────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.list`, 'Show me all room options'),
      );
      await deliverAll();
      const listInteractive = transport.interactive[1];
      assertEqual(listInteractive.message.kind, 'list', 'five options sent as a list');
      assertEqual(
        listInteractive.message.kind === 'list' ? listInteractive.message.options.length : 0,
        5,
        'all rows offered',
      );

      // ── approved CTA sends; an invented URL falls back to text ──────────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.cta`, "What's your website?"),
      );
      await deliverAll();
      const ctaInteractive = transport.interactive[2];
      assertEqual(ctaInteractive.message.kind, 'cta_url', 'approved CTA sent');
      assertEqual(
        ctaInteractive.message.kind === 'cta_url' ? ctaInteractive.message.cta.url : '',
        'https://hotel.example/stay',
        'CTA uses the hotel link',
      );

      const textBefore = transport.sent.length;
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.spa`, 'Where is the spa?'),
      );
      await deliverAll();
      assertEqual(transport.interactive.length, 3, 'invented URL is not sent as a CTA');
      assertEqual(transport.sent.length, textBefore + 1, 'invented URL falls back to text');
      assert(
        transport.sent.at(-1)?.body.includes('ground floor'),
        'fallback text answers the question',
      );

      // ── the model offers the booking form: the server makes the link ────
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.book`, 'I want to book a room'),
      );
      await deliverAll();
      const formInteractive = transport.interactive[3];
      assertEqual(formInteractive.message.kind, 'cta_url', 'booking form sent as a link button');
      const formUrl =
        formInteractive.message.kind === 'cta_url' ? formInteractive.message.cta.url : '';
      assert(/\/book\/[A-Za-z0-9_-]{43}$/.test(formUrl), `booking link has a token: ${formUrl}`);
      const token = formUrl.split('/book/')[1];
      const resolved = await bookingLinks.resolve(token);
      assertEqual(resolved.status, 'ok', 'booking link resolves');
      assertEqual(
        resolved.status === 'ok' ? resolved.link.conversationId : null,
        conversation.id,
        'booking link points at this conversation',
      );
      assertEqual((await bookingLinks.resolve('x'.repeat(43))).status, 'missing', 'unknown token');
      assertEqual(
        (await bookingLinks.resolve(token, new Date(Date.now() + 25 * 3_600_000))).status,
        'expired',
        'link expires after 24 hours',
      );

      // ── tapping "Book a room" opens the form with no model call ─────────
      await inboundService.handle(inbound(hotel.id, waId, `wamid.${stamp}.ask`, 'Can I book?'));
      await deliverAll();
      const askInteractive = transport.interactive[4];
      assertEqual(askInteractive.message.kind, 'buttons', 'Book a room offered as a button');
      const modelCalls = model.requests.length;
      await inboundService.handle(
        inbound(hotel.id, waId, `wamid.${stamp}.bookroom`, BOOK_A_ROOM.title, {
          choiceId: 'o1',
          replyToProviderMessageId: askInteractive.providerMessageId,
          rawType: 'interactive',
        }),
      );
      await deliverAll();
      assertEqual(model.requests.length, modelCalls, 'Book a room tap made no model call');
      const tapForm = transport.interactive[5];
      assertEqual(tapForm.message.kind, 'cta_url', 'Book a room tap sent the form link');
      assertEqual(tapForm.message.body, BOOKING_FORM_PROMPT, 'form link has the prompt text');

      // ── a submitted form is saved for staff, then answered ──────────────
      const submitted = await channelInbound.submitBookingForm({
        conversationId: conversation.id,
        submissionKey: `eval-${stamp}-1`,
        form: parsedForm,
      });
      await submitted.reply;
      await deliverAll();
      assert(
        model.lastUserMessage().startsWith('I filled in the booking form:'),
        `model saw a readable form summary: ${model.lastUserMessage()}`,
      );
      assert(
        model.lastUserMessage().includes('10 Feb 2027 to 12 Feb 2027'),
        'summary contains the dates',
      );

      const inquiry = await inquiries.findLatestByConversation(conversation.id);
      assert(inquiry, 'form created an enquiry');
      assertEqual(inquiry?.stay?.checkIn, '2027-02-10', 'check-in from form');
      assertEqual(inquiry?.stay?.checkOut, '2027-02-12', 'check-out from form');
      assertEqual(inquiry?.stay?.adults, 2, 'adults from form');
      assertEqual(inquiry?.stay?.children, 2, 'children from form');
      assertEqual(inquiry?.childAges?.join(','), '0,9', 'child ages saved');
      assertEqual(inquiry?.specialRequests, 'Late check-in', 'special requests saved');
      assertEqual(inquiry?.guest?.email, 'riya@example.com', 'guest email saved');
      assertEqual(inquiry?.status, 'waiting_user', 'complete stay waits for staff');
      const lead = await leads.findByConversation(conversation.id);
      assertEqual(lead?.email, 'riya@example.com', 'lead email saved');
      assertEqual(lead?.name, 'Riya Sharma', 'lead name from form');
      assertEqual(lead?.phone, waId, 'WhatsApp number stays the lead phone');

      const formInbound = (await messages.listByConversation(conversation.id)).find(
        (message) => message.providerMessageId === `form:eval-${stamp}-1`,
      );
      assertEqual(formInbound?.type, 'form', 'form stored as a guest form message');

      // A retried request with the same key is ignored.
      const callsBeforeRetry = model.requests.length;
      await (
        await channelInbound.submitBookingForm({
          conversationId: conversation.id,
          submissionKey: `eval-${stamp}-1`,
          form: parsedForm,
        })
      ).reply;
      assertEqual(model.requests.length, callsBeforeRetry, 'duplicate submission not answered');

      // ── a rejected interactive send still answers in text ───────────────
      transport.failInteractiveOnce = new WhatsAppApiError('invalid row', 400, 100);
      const sentBefore = transport.sent.length;
      await inboundService.handle(inbound(hotel.id, waId, `wamid.${stamp}.offers`, 'Any offers?'));
      await deliverAll();
      assertEqual(transport.sent.length, sentBefore + 1, 'rejected interactive fell back to text');
      assert(
        transport.sent.at(-1)?.body.includes('seasonal offer'),
        'fallback text is the model reply',
      );
      const offerMessage = await lastAgent(conversation.id);
      assertEqual(
        (offerMessage?.payload as { interactive?: unknown })?.interactive,
        undefined,
        'failed interactive leaves no offered chips',
      );
      assertEqual(
        offerMessage?.providerMessageId,
        transport.sent.at(-1)?.providerMessageId,
        'text provider id stored',
      );

      console.log('  buttons, list, CTA, booking form, tap resolution and fallback verified');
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
      await mongoClient.inquiryEvent.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.emailOutbox.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.inquiry.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.bookingLink.deleteMany({ where: { hotelId: hotel.id } });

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
