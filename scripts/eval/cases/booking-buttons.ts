import 'reflect-metadata';
import { planInteractive } from '../../../src/channels/interactive';
import {
  BOOKING_TAPS,
  BookingStepService,
  readSummary,
  summaryText,
  type BookingSummary,
} from '../../../src/booking/booking-step';
import type { BookingService } from '../../../src/booking/booking.service';
import type { QuoteService, StayQuote } from '../../../src/booking/quote.service';
import type { Conversation, Hotel, Message } from '../../../src/generated/prisma-mongo';
import type { MessageRepository } from '../../../src/prisma/mongo/repositories/message.repository';
import { WHATSAPP_INTERACTIVE_LIMITS } from '../../../src/whatsapp/adapter';
import { assert, assertEqual } from '../assert';

/**
 * The booking buttons, answered without a model:
 * Book now → summary with Confirm / Edit (price from a fresh quote);
 * Confirm → "Complete booking" link to the provider's page, and the front
 * desk is told; Edit → Change dates / guests / room; Change room → the room
 * is forgotten. Taps that no longer fit fall through to the agents.
 */

const URL =
  'https://www.secure-booking-engine.com/accounts/A/properties/P/reservation-client-website/?checkIn=2026-12-20';
const HOTEL = {
  id: 'h1',
  slug: 'annsun',
  name: 'Annsun Hotels',
  provider: { type: 'djubo', showPrices: true },
} as unknown as Hotel;
const CONVERSATION = {
  id: 'c1',
  channel: 'whatsapp',
  context: {
    stay: { checkIn: '2026-12-20', checkOut: '2026-12-25', adults: 3, children: null, rooms: 1 },
    selectedRoom: null,
  },
} as unknown as Conversation;

const DLX = {
  provider: 'djubo',
  quoteId: 'ref-2',
  roomName: 'Dlx',
  nightlyRate: 3466.66,
  currency: 'INR',
  quotedAt: new Date(),
  ratePlanName: 'Best available rate with EP meal plan',
  totalPrice: 18199.96,
  bookingUrl: URL,
};

export const bookingButtonsCase = {
  name: 'booking-buttons',
  async run(): Promise<void> {
    let quoted: string | null = null;
    let quote: StayQuote | null = { quote: DLX, options: [DLX], roomChosen: true, showRate: true };
    const quotes = {
      quote: (_hotel: unknown, _stay: unknown, room: string | null) => {
        quoted = room;
        return Promise.resolve(quote);
      },
    } as unknown as QuoteService;
    const calls: string[] = [];
    let confirmedWith: unknown = null;
    const bookings = {
      guestConfirmed: (_h: unknown, _c: unknown, summary: unknown) => {
        calls.push('confirmed');
        confirmedWith = summary;
        return Promise.resolve();
      },
      clearRoom: () => {
        calls.push('cleared');
        return Promise.resolve();
      },
    } as unknown as BookingService;
    let outbound: Message[] = [];
    const messages = {
      recentOutbound: () => Promise.resolve(outbound),
    } as unknown as MessageRepository;
    const steps = new BookingStepService(quotes, bookings, messages);
    const ask = (text: string, conversation = CONVERSATION) =>
      steps.answer({ hotel: HOTEL, conversation, text });

    // ── Book now → summary ─────────────────────────────────────────────────
    const summaryStep = await ask('Book the Dlx');
    assert(summaryStep?.kind === 'summary', 'Book now → summary');
    assertEqual(quoted, 'Dlx', 'fresh quote for the tapped room');
    const text = summaryStep.decision.reply;
    assert(text.includes('Room: Dlx\nMeal plan: Room only'), 'room and meal plan');
    assertEqual(
      summaryStep.decision.booking?.roomType,
      'Dlx · Room only',
      'enquiry gets room and plan',
    );
    assert(text.includes('20 Dec 2026 → 25 Dec 2026 (5 nights)'), 'dates and nights');
    assert(text.includes('Guests: 3 adults'), 'guests');
    assert(text.includes('Price: INR 3,466.66 per night'), 'nightly price');
    assert(text.includes('Total: INR 18,199.96 incl. taxes'), 'total with tax');
    assertEqual(
      summaryStep.decision.options.map((option) => option.title).join(','),
      'Confirm,Edit',
      'Confirm and Edit',
    );
    assertEqual(summaryStep.decision.options[0].value, BOOKING_TAPS.confirm, 'Confirm value');
    assertEqual(summaryStep.summary.bookingUrl, URL, 'booking link kept for Confirm');

    // WhatsApp renders it as two reply buttons.
    const buttons = planInteractive({
      body: text,
      options: summaryStep.decision.options,
      limits: WHATSAPP_INTERACTIVE_LIMITS,
    });
    assertEqual(buttons?.kind, 'buttons', 'WhatsApp reply buttons');

    // Prices hidden → no amounts in the summary.
    quote = { ...quote, showRate: false };
    const hiddenStep = await ask('Book the Dlx');
    assert(
      hiddenStep?.kind === 'summary' && !hiddenStep.decision.reply.includes('3,466'),
      'no price when hidden',
    );
    assert(
      hiddenStep.decision.reply.includes('Price: shown on the booking page'),
      'price on the booking page',
    );
    quote = { ...quote, showRate: true };

    // Room no longer available (quote picks another) → agents answer instead.
    quote = { quote: DLX, options: [DLX], roomChosen: false, showRate: true };
    assertEqual(await ask('Book the Suite'), null, 'unavailable room → agents');
    quote = null;
    assertEqual(await ask('Book the Dlx'), null, 'no live quote → agents');
    assertEqual(
      await ask('Book the Dlx', {
        ...CONVERSATION,
        context: { stay: { checkIn: '2026-12-20' } },
      } as unknown as Conversation),
      null,
      'incomplete stay → agents',
    );

    // ── Confirm / Edit need a summary first ────────────────────────────────
    assertEqual(await ask(BOOKING_TAPS.confirm), null, 'Confirm without a summary → agents');
    assertEqual(await ask(BOOKING_TAPS.edit), null, 'Edit without a summary → agents');

    const stored = summaryStep.summary;
    outbound = [
      { payload: { intent: 'other' }, createdAt: new Date() },
      { payload: { bookingSummary: stored }, createdAt: new Date() },
    ] as unknown as Message[];

    const confirm = await ask('confirm booking');
    assert(confirm?.kind === 'confirm', 'Confirm → booking link');
    assertEqual(confirm.decision.cta?.url, URL, 'link to the provider page');
    assertEqual(confirm.decision.cta?.label, 'Complete booking', 'Complete booking label');
    assert(
      confirm.decision.reply.includes('reserved once the booking is completed'),
      'never claims a hold',
    );
    assertEqual(calls.join(','), 'confirmed', 'front desk told');
    assertEqual(
      (confirmedWith as { linkSent: boolean }).linkSent,
      true,
      'staff know the link was sent',
    );

    // The link goes out as a WhatsApp link button only because it is trusted.
    const cta = { label: 'Complete booking', url: URL };
    assertEqual(
      planInteractive({
        body: confirm.decision.reply,
        cta,
        limits: WHATSAPP_INTERACTIVE_LIMITS,
        allowedUrls: [],
      }),
      null,
      'untrusted link dropped',
    );
    assertEqual(
      planInteractive({
        body: confirm.decision.reply,
        cta,
        limits: WHATSAPP_INTERACTIVE_LIMITS,
        allowedUrls: [URL],
      })?.kind,
      'cta_url',
      'trusted link → link button',
    );

    // No booking link → staff confirm instead.
    outbound = [
      { payload: { bookingSummary: { ...stored, bookingUrl: null } }, createdAt: new Date() },
    ] as unknown as Message[];
    const noLink = await ask(BOOKING_TAPS.confirm);
    assert(noLink?.kind === 'confirm' && !noLink.decision.cta, 'no link → no button');
    assert(noLink.decision.reply.includes('team'), 'hotel team will confirm');

    // A stale summary (over a day old) is not confirmed.
    outbound = [
      { payload: { bookingSummary: stored }, createdAt: new Date(Date.now() - 2 * 86_400_000) },
    ] as unknown as Message[];
    assertEqual(await ask(BOOKING_TAPS.confirm), null, 'stale summary → agents');

    outbound = [
      { payload: { bookingSummary: stored }, createdAt: new Date() },
    ] as unknown as Message[];
    const edit = await ask(BOOKING_TAPS.edit);
    assert(edit?.kind === 'edit', 'Edit → choices');
    assertEqual(
      edit.decision.options.map((option) => option.title).join(','),
      'Change dates,Change guests,Change room',
      'what to change',
    );

    calls.length = 0;
    const change = await ask(BOOKING_TAPS.changeRoom);
    assertEqual(change?.kind, 'change_room', 'Change room handled');
    assertEqual(calls.join(','), 'cleared', 'room forgotten');
    assertEqual(await ask(BOOKING_TAPS.changeDates), null, 'Change dates → agents ask');
    assertEqual(await ask('What time is check-in?'), null, 'other messages → agents');

    // ── Stored summary round trip ──────────────────────────────────────────
    const back = readSummary({
      bookingSummary: JSON.parse(JSON.stringify(stored)) as BookingSummary,
    });
    assertEqual(back?.total, 18199.96, 'summary reads back');
    assertEqual(
      readSummary({ bookingSummary: { ...stored, bookingUrl: 'http://evil.example' } })?.bookingUrl,
      null,
      'non-https link dropped',
    );
    assert(
      summaryText({ ...stored, children: 2, rooms: 2 }).includes(
        'Guests: 3 adults, 2 children, 2 rooms',
      ),
      'children and rooms',
    );
  },
};
