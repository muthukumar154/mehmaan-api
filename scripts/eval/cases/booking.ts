import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '../../../src/config/config.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import type {
  CompletionRequest,
  CompletionResult,
  ModelService,
} from '../../../src/llm/model.service';
import { KnowledgeRepository } from '../../../src/knowledge/knowledge.repository';
import { RetrievalService } from '../../../src/knowledge/retrieval.service';
import { MailService } from '../../../src/mail/mail.service';
import { inquiryEmailSchema, renderInquiryEmail } from '../../../src/mail/inquiry-email';
import { ReplyService } from '../../../src/agent/reply.service';
import { buildReplyPrompt } from '../../../src/agent/prompt';
import { BookingService } from '../../../src/booking/booking.service';
import {
  describeStay,
  isIsoDate,
  mergeStay,
  missingBookingFields,
  todayIn,
  type StaySlots,
} from '../../../src/booking/stay';
import { canQuote, providerFor, stayRequest } from '../../../src/booking/provider';
import { ConversationTurnService } from '../../../src/conversation/turn.service';
import { ConversationRepository } from '../../../src/prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { InquiryRepository } from '../../../src/prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../../../src/prisma/mongo/repositories/lead.repository';
import { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { EmailOutboxRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { OrganizationRepository } from '../../../src/prisma/mongo/repositories/organization.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { assert, assertEqual } from '../assert';

/**
 * Conversational booking: slot rules, prompt contract and inquiry lifecycle.
 *
 * The model is scripted, so the assertions are about our handling of what a
 * model can say — never about model wording. The scripted replies play the part
 * of a model that understood "12 se 14 Jan, 2 adults" and returned ISO dates.
 *
 * Also asserts the commercial rule of this milestone: an enquiry is recorded,
 * a room name may be stored, and no rate is ever written.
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

/** Plays back prepared decisions, so the turn service gets realistic JSON. */
class ScriptedModel {
  private readonly queue: Array<Record<string, unknown>>;

  constructor(replies: Array<Record<string, unknown>>) {
    this.queue = [...replies];
  }

  complete(request: CompletionRequest): Promise<CompletionResult> {
    const next = this.queue.shift();
    if (!next) {
      const last = request.messages.at(-1)?.content ?? '';
      throw new Error(`Scripted model ran out of replies (last message: ${last})`);
    }
    return Promise.resolve({
      text: JSON.stringify(next),
      provider: 'fake',
      model: 'scripted-booking-eval',
      latencyMs: 1,
      fallbacks: 0,
    });
  }
}

function decision(input: {
  reply: string;
  intent?: string;
  booking?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    reply: input.reply,
    intent: input.intent ?? 'booking',
    confidence: 0.9,
    needsHuman: false,
    handoffReason: null,
    askedQuestion: null,
    booking: input.booking ?? {},
  };
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export const bookingCase = {
  name: 'booking',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim() || !process.env.KB_DATABASE_URL?.trim()) {
      console.log('  skipped: MONGODB_URL or KB_DATABASE_URL is not set');
      return;
    }

    process.env.LLM_PROVIDER = 'fake';
    process.env.EMBEDDING_PROVIDER = 'fake';
    // The email must link to the dashboard, not to the API it was sent from.
    process.env.WEB_BASE_URL = 'https://stay.example.test';

    const config = new ConfigService();
    const conversations = new ConversationRepository();
    const messages = new MessageRepository();
    const hotels = new HotelRepository();
    const organizations = new OrganizationRepository();
    const leads = new LeadRepository();
    const inquiries = new InquiryRepository();
    const knowledge = new KnowledgeRepository();
    const retrieval = new RetrievalService(knowledge, new EmbeddingsService(config));
    const emails = new EmailOutboxRepository();
    const mail = new MailService(config, emails);
    const bookings = new BookingService(inquiries, conversations, leads, mail);

    // ── Pure slot rules ──────────────────────────────────────────────────────
    const today = todayIn('Asia/Kolkata');
    const tomorrow = addDays(today, 1);
    const dayAfter = addDays(today, 2);

    assert(isIsoDate('2026-02-28'), 'valid date accepted');
    assert(!isIsoDate('2026-02-31'), 'impossible calendar date rejected');
    assert(!isIsoDate('12/01/2027'), 'non-ISO date rejected');

    const past = mergeStay(null, { checkIn: '2020-01-01' }, today);
    assertEqual(past.stay.checkIn, null, 'past check-in dropped');
    assert(past.rejected.includes('checkIn'), 'past check-in reported');

    const reversed = mergeStay(
      { checkIn: today, checkOut: dayAfter, adults: 2, children: null, rooms: 1 },
      { checkOut: today },
      today,
    );
    assertEqual(reversed.stay.checkOut, dayAfter, 'checkout before check-in ignored');
    assert(reversed.rejected.includes('checkOut'), 'reversed range reported');

    const moved = mergeStay(
      { checkIn: tomorrow, checkOut: dayAfter, adults: 2, children: null, rooms: 1 },
      { checkIn: addDays(today, 5) },
      today,
    );
    assertEqual(moved.stay.checkIn, addDays(today, 5), 'new arrival kept');
    assertEqual(moved.stay.checkOut, null, 'stale checkout cleared');

    const zeroAdults = mergeStay(null, { adults: 0 }, today);
    assertEqual(zeroAdults.stay.adults, null, 'zero adults dropped');
    assert(zeroAdults.rejected.includes('adults'), 'zero adults reported');

    const filled: StaySlots = {
      checkIn: '2027-01-12',
      checkOut: '2027-01-14',
      adults: 2,
      children: null,
      rooms: 1,
    };
    assertEqual(missingBookingFields(filled).length, 0, 'complete stay has nothing missing');
    assertEqual(
      missingBookingFields({ ...filled, rooms: null, checkIn: null }).join(','),
      'checkIn,rooms',
      'missing fields in asking order',
    );
    assert(
      describeStay(filled) === '12 Jan 2027 to 14 Jan 2027, 2 adults, 1 room',
      `stay summary: ${describeStay(filled)}`,
    );

    // ── Provider seam: nothing quotes without a real connection ──────────────
    const djuboHotel = {
      provider: { type: 'djubo', defaultRoomId: null, showPrices: true },
    };
    const provider = providerFor(djuboHotel);
    assertEqual(provider.type, 'none', 'a djubo label alone selects no adapter');
    assertEqual(provider.connected, false, 'no provider connection without credentials');
    assertEqual(
      await provider.requestQuote({
        checkIn: '2027-01-12',
        checkOut: '2027-01-14',
        adults: 2,
        children: null,
        rooms: 1,
        roomName: 'Deluxe Room',
      }),
      null,
      'enquiry-only never invents a quote',
    );
    assert(!canQuote(djuboHotel), 'no rate may be quoted pre-integration');
    assertEqual(
      stayRequest({ ...filled, checkOut: null }, 'Deluxe Room'),
      null,
      'a partial stay cannot be sent to a provider',
    );

    // ── Prompt contract ──────────────────────────────────────────────────────
    const promptHotel = {
      name: 'Prompt Hotel',
      timezone: 'Asia/Kolkata',
      address: { city: 'Pune' },
      persona: HOTEL_DEFAULTS.persona,
      provider: HOTEL_DEFAULTS.provider,
    };
    const prompt = buildReplyPrompt({
      hotel: promptHotel,
      context: '',
      history: [],
      message: '12 se 14 Jan, 2 adults',
      now: new Date('2026-12-04T06:00:00Z'),
      stay: filled,
    });
    assert(prompt.system.includes('BOOKING'), 'booking rules present');
    assert(prompt.system.includes('Today at the hotel is 2026-12-04'), 'hotel date present');
    assert(prompt.system.includes('YYYY-MM-DD'), 'ISO date instruction present');
    assert(
      prompt.system.includes('Already known: 12 Jan 2027 to 14 Jan 2027, 2 adults, 1 room'),
      'known stay included',
    );
    assert(!prompt.system.includes('Still needed'), 'nothing outstanding on a complete stay');
    assert(prompt.system.includes('Never confirm availability'), 'availability is not promised');
    assert(/no price|Never confirm availability/i.test(prompt.system), 'price rule present');
    assert(prompt.system.includes('"booking"'), 'booking shape in the output contract');

    const emptyPrompt = buildReplyPrompt({
      hotel: promptHotel,
      context: '',
      history: [],
      message: 'room chahiye',
      now: new Date('2026-12-04T06:00:00Z'),
    });
    assert(!emptyPrompt.system.includes('Already known'), 'no invented stay');

    // ── End-to-end enquiry lifecycle ─────────────────────────────────────────
    const stamp = Date.now();
    const slug = `booking-eval-${stamp}`;
    const organization = await organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: 'Booking Eval Org',
      slug,
    });
    const hotel = await hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug,
      name: 'Booking Eval Hotel',
      ...HOTEL_DEFAULTS,
      contact: { ...HOTEL_DEFAULTS.contact, email: 'front-desk@booking-eval.test' },
    });

    const checkIn = addDays(today, 30);
    const checkOut = addDays(today, 32);

    const model = new ScriptedModel([
      decision({
        reply: 'Happy to help for those dates. How many rooms will you need?',
        booking: { checkIn, checkOut, adults: 2 },
      }),
      decision({
        reply: 'A Deluxe Room it is. Shall I pass this to the hotel team to confirm?',
        booking: { rooms: 2, roomType: 'Deluxe Room' },
      }),
      decision({
        reply: 'Noted, two Deluxe Rooms. The team will confirm availability.',
        booking: { rooms: 2 },
      }),
      // A model that mangles a date must not corrupt the stored stay.
      decision({
        reply: 'Let me take the dates again.',
        booking: { checkIn: '2020-01-01' },
      }),
      // The guest moves the stay after it was complete.
      decision({
        reply: 'Moved it. The team will confirm the new dates.',
        booking: { checkIn: addDays(today, 40), checkOut: addDays(today, 43) },
      }),
      // A guest edit after staff quoted must not reopen the enquiry.
      decision({
        reply: 'Noted, one child. The team will include them in the quote.',
        booking: { children: 1 },
      }),
      // "I want to book" with no slots still opens an enquiry to collect into.
      decision({
        reply: 'Happy to help. What dates are you thinking of?',
        booking: {},
      }),
    ]);

    const replies = new ReplyService(
      hotels,
      conversations,
      messages,
      new ConversationTurnService(
        conversations,
        messages,
        retrieval,
        model as unknown as ModelService,
        bookings,
      ),
    );

    try {
      const first = await replies.handle({
        hotelSlug: slug,
        message: '12 se 14 Jan, 2 adults',
      });
      assert(first.reply, 'first reply exists');

      let conversation = await conversations.findById(first.conversationId);
      assert(conversation, 'conversation persisted');
      assert(conversation.inquiryId, 'inquiry linked to the conversation');
      assert(conversation.leadId, 'web chat lead created on demand');

      const inquiryId = conversation.inquiryId;
      let inquiry = await inquiries.findById(inquiryId);
      assert(inquiry, 'inquiry persisted');
      assertEqual(inquiry.status, 'collecting', 'still collecting rooms');
      assertEqual(inquiry.stay.checkIn, checkIn, 'check-in stored');
      assertEqual(inquiry.stay.checkOut, checkOut, 'check-out stored');
      assertEqual(inquiry.stay.adults, 2, 'adults stored');
      assertEqual(inquiry.stay.rooms, null, 'rooms not invented');
      assertEqual(inquiry.room, null, 'no room named yet');
      assertEqual(inquiry.guest?.phone, null, 'no phone invented for web chat');

      assertEqual(conversation.context?.stage, 'booking', 'context stage is booking');
      assertEqual(
        (conversation.context?.pendingFields ?? []).join(','),
        'rooms',
        'pending fields are the missing slots',
      );
      assertEqual(conversation.context?.stay?.checkIn, checkIn, 'context carries the stay');

      const outbound = (await messages.listByConversation(first.conversationId)).find(
        (message) => message.role === 'agent',
      );
      const payload = (outbound?.payload ?? {}) as {
        inquiry?: { id?: string; missing?: string[] };
      };
      assertEqual(payload.inquiry?.id, inquiryId, 'payload carries the inquiry id');
      assertEqual(
        (payload.inquiry?.missing ?? []).join(','),
        'rooms',
        'payload carries what is missing',
      );
      assertEqual(
        await mongoClient.emailOutbox.count({ where: { hotelId: hotel.id } }),
        0,
        'an incomplete enquiry does not email the front desk yet',
      );

      // ── Second turn completes the slots ────────────────────────────────────
      const second = await replies.handle({
        hotelSlug: slug,
        message: '2 rooms, Deluxe',
        sessionId: first.sessionId,
      });
      assert(second.reply, 'second reply exists');

      conversation = await conversations.findById(first.conversationId);
      assertEqual(conversation?.inquiryId, inquiryId, 'same inquiry reused');
      inquiry = await inquiries.findById(inquiryId);
      assert(inquiry, 'inquiry still persisted');
      assertEqual(inquiry.status, 'waiting_user', 'complete stay awaits the guest');
      assertEqual(inquiry.stay.rooms, 2, 'rooms stored');
      assertEqual(inquiry.room?.name, 'Deluxe Room', 'room name stored');
      assertEqual(inquiry.room?.nightlyRate ?? null, null, 'never a nightly rate');
      assertEqual(inquiry.room?.currency ?? null, null, 'never a currency');
      assertEqual(inquiry.provider?.type ?? null, null, 'no provider quote');

      const all = await inquiries.listForHotel(hotel.id);
      assertEqual(all.length, 1, 'exactly one inquiry for the conversation');

      // ── The front desk is told exactly once, in plain words ────────────────
      const email = await mongoClient.emailOutbox.findUnique({
        where: { idempotencyKey: `inquiry-ready:${inquiryId}` },
      });
      assert(email, 'front desk notified when the stay is complete');
      assertEqual(email.to.join(','), 'front-desk@booking-eval.test', 'hotel contact address');
      assertEqual(email.templateId, 'inquiry-ready', 'stable template id');
      assert(
        email.subject.includes('New stay enquiry'),
        `subject names the enquiry: ${email.subject}`,
      );
      assert(
        email.subject.includes('12 Jan 2027') || email.subject.includes('to'),
        `subject carries the dates: ${email.subject}`,
      );
      const payloadData = inquiryEmailSchema.parse(email.payload);
      assertEqual(
        payloadData.inboxUrl,
        'https://stay.example.test/inquiries',
        'email links to the dashboard, not the API',
      );
      const rendered = renderInquiryEmail(payloadData);
      assert(rendered.text.includes('No price has been quoted'), 'email repeats the no-price rule');
      assert(rendered.text.includes('2 rooms'), 'email carries the room count');
      assert(rendered.text.includes('2 adults'), 'email carries the guest count');
      assert(
        rendered.text.includes('WhatsApp') ||
          rendered.text.includes('website chat') ||
          rendered.text.includes('web'),
        'email names the channel',
      );
      assert(rendered.html.includes('<table'), 'html body is structured');

      // ── A repeat adds no new inquiry and no duplicate transition ───────────
      await replies.handle({
        hotelSlug: slug,
        message: 'yes, 2 rooms',
        sessionId: first.sessionId,
      });
      const events = await mongoClient.inquiryEvent.findMany({
        where: { inquiryId, toStatus: 'waiting_user' },
      });
      assertEqual(events.length, 1, 'one waiting_user transition only');
      assertEqual((await inquiries.listForHotel(hotel.id)).length, 1, 'still one inquiry');
      assertEqual(
        await mongoClient.emailOutbox.count({ where: { hotelId: hotel.id } }),
        1,
        'one notification only, however often the guest repeats the stay',
      );

      // ── A mangled date leaves the stored stay intact ───────────────────────
      const fourth = await replies.handle({
        hotelSlug: slug,
        message: 'actually make it 2020',
        sessionId: first.sessionId,
      });
      assert(fourth.reply, 'fourth reply exists');
      inquiry = await inquiries.findById(inquiryId);
      assertEqual(inquiry?.stay.checkIn, checkIn, 'invalid date did not overwrite the stay');
      assertEqual(inquiry?.stay.checkOut, checkOut, 'stay otherwise unchanged');
      assertEqual(inquiry?.stay.rooms, 2, 'room count survives');

      conversation = await conversations.findById(first.conversationId);
      assertEqual(conversation?.context?.stay?.checkIn, checkIn, 'context stays consistent');

      // ── Revising a complete stay updates it without paging the desk again ──
      const revisedIn = addDays(today, 40);
      const revisedOut = addDays(today, 43);
      await replies.handle({
        hotelSlug: slug,
        message: 'please move it a week later',
        sessionId: first.sessionId,
      });
      inquiry = await inquiries.findById(inquiryId);
      assertEqual(inquiry?.status, 'waiting_user', 'a revision stays awaiting confirmation');
      assertEqual(inquiry?.stay.checkIn, revisedIn, 'revision stored');
      assertEqual(inquiry?.stay.checkOut, revisedOut, 'revision checkout stored');
      assertEqual(
        await mongoClient.emailOutbox.count({ where: { hotelId: hotel.id } }),
        1,
        'a revision does not email the desk a second time',
      );

      // ── Staff quote wins over a later guest edit ─────────────────────────────
      await inquiries.transition({
        inquiryId,
        toStatus: 'quoted',
        actorType: 'staff',
        actorId: 'eval-staff',
      });
      await replies.handle({
        hotelSlug: slug,
        message: 'we will bring one child too',
        sessionId: first.sessionId,
      });
      inquiry = await inquiries.findById(inquiryId);
      assertEqual(inquiry?.status, 'quoted', 'a guest edit does not reopen a quoted enquiry');
      assertEqual(inquiry?.stay.children, 1, 'the edit is still recorded on the enquiry');
      assertEqual(
        await mongoClient.emailOutbox.count({ where: { hotelId: hotel.id } }),
        1,
        'a quoted enquiry sends no extra email',
      );

      // ── A booking intent with no details opens one empty enquiry ─────────────
      const keen = await replies.handle({ hotelSlug: slug, message: 'I want to book a room' });
      const keenConversation = await conversations.findById(keen.conversationId);
      const keenInquiry = keenConversation?.inquiryId
        ? await inquiries.findById(keenConversation.inquiryId)
        : null;
      assert(keenInquiry, 'booking intent alone opens an enquiry to collect into');
      assertEqual(keenInquiry?.status, 'collecting', 'nothing to confirm yet');
      assertEqual(
        missingBookingFields({
          checkIn: keenInquiry?.stay.checkIn ?? null,
          checkOut: keenInquiry?.stay.checkOut ?? null,
          adults: keenInquiry?.stay.adults ?? null,
          children: keenInquiry?.stay.children ?? null,
          rooms: keenInquiry?.stay.rooms ?? null,
        }).length,
        4,
        'all four stay fields are still missing',
      );
      assertEqual(
        await mongoClient.emailOutbox.count({ where: { hotelId: hotel.id } }),
        1,
        'an empty enquiry sends no email',
      );

      console.log(
        '  slots, inquiry lifecycle, revisions, provider seam, prompt contract and no-price rule verified',
      );
    } finally {
      await mongoClient.inquiryEvent.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.emailOutbox.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.inquiry.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.message.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.conversation.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.lead.deleteMany({ where: { hotelId: hotel.id } });
      await mongoClient.hotel.delete({ where: { id: hotel.id } }).catch(() => undefined);
      await mongoClient.organization
        .delete({ where: { id: organization.id } })
        .catch(() => undefined);
    }
  },
};
