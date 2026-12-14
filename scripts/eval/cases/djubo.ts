import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { checkFacts } from '../../../src/agent/orchestrator/fact-check';
import { createDjuboProvider, roomOptions } from '../../../src/booking/djubo.adapter';
import { mealPlanLabel, optionLabel } from '../../../src/booking/meal-plan';
import {
  availabilityBody,
  bodyErrors,
  HttpDjuboClient,
  nightsOf,
  parseAvailability,
} from '../../../src/booking/djubo.client';
import type { StayQuote } from '../../../src/booking/quote.service';
import { pickedRoom, roomChoices, roomsIntro } from '../../../src/booking/room-cards';
import { planRich, readContentPayload } from '../../../src/channels/rich';
import { ConfigService } from '../../../src/config/config.service';
import { INSTAGRAM_RICH_LIMITS } from '../../../src/instagram/adapter';
import { WHATSAPP_RICH_LIMITS } from '../../../src/whatsapp/adapter';
import { buildRichPayload } from '../../../src/whatsapp/transport';
import { assert, assertEqual } from '../assert';

/**
 * Djubo live availability against a real (trimmed) Djubo response: the
 * request body, the parser (rate vs tax line items, nightly before tax), the
 * HTTP client against a fake Djubo (success, cache, error body, HTTP 500,
 * timeout), room options, room cards on WhatsApp (interactive carousel, no
 * template) and Instagram, the tap back to a room, and the fact check.
 */

const CREDENTIALS = { apiKey: 'djubo-secret-token', djuboHotelId: '259', taHotelId: '258705' };
// The stay the fixture was fetched for: 5 nights, 3 adults.
const STAY = {
  checkIn: '2026-12-20',
  checkOut: '2026-12-25',
  adults: 3,
  children: 0,
  rooms: 1,
  roomName: null,
};
const FIXTURE: unknown = JSON.parse(
  readFileSync(join(__dirname, '..', 'fixtures', 'djubo-availability.json'), 'utf8'),
);

export const djuboCase = {
  name: 'djubo',
  async run(): Promise<void> {
    // ── Request body ───────────────────────────────────────────────────────
    const body = availabilityBody(CREDENTIALS, { ...STAY, adults: 3, children: 1, rooms: 2 });
    assertEqual(body.start_date, '2026-12-20', 'start date');
    assertEqual(body.end_date, '2026-12-25', 'end date');
    assertEqual(
      JSON.stringify(body.party),
      JSON.stringify([
        { adults: 2, childrens: 1 },
        { adults: 1, childrens: 0 },
      ]),
      'party split per room',
    );
    assertEqual(body.hotels[0].ta_hotel_id, 258705, 'ta_hotel_id is a number');
    assertEqual(body.hotels[0].partner_hotel_code, '259', 'partner_hotel_code');
    assert(
      body.requested_payload.category_modifiers.real_time_pricing,
      'real-time pricing requested',
    );
    const lone = availabilityBody(CREDENTIALS, {
      ...STAY,
      adults: null,
      children: null,
      rooms: null,
    });
    assertEqual(
      JSON.stringify(lone.party),
      JSON.stringify([{ adults: 2, childrens: 0 }]),
      'defaults to 2 adults, 1 room',
    );
    assertEqual(nightsOf(STAY), 5, 'five nights');

    // ── Parser, on the real response ───────────────────────────────────────
    const rates = parseAvailability(FIXTURE, 5);
    assertEqual(rates.length, 7, 'every rate read');
    const dlxEp = rates.find((rate) => rate.roomName === 'Dlx' && rate.ratePlanId === '1');
    assertEqual(dlxEp?.nightlyRate, 3466.66, 'room rate over 5 nights, before tax');
    assertEqual(dlxEp?.totalPrice, 18199.96, 'total includes tax');
    assertEqual(dlxEp?.currency, 'INR', 'currency');
    assertEqual(dlxEp?.ratePlanName, 'Best available rate with EP meal plan', 'rate plan name');
    assert(dlxEp?.photos?.[0]?.startsWith('https://djubo-static.s3.amazonaws.com/'), 'room photo');
    assert(
      dlxEp?.bookingUrl?.startsWith('https://www.secure-booking-engine.com/'),
      'booking link kept',
    );
    assertEqual(dlxEp?.quoteRef, 'ref-2', 'partner_data is the quote reference');

    const options = roomOptions(rates);
    assertEqual(
      options.map((rate) => `${rate.roomName}:${rate.nightlyRate}`).join(','),
      'Dlx:3466.66,Dlx with Balcony:4128.57,Dlx with pantry:4128.57',
      'cheapest rate per room, cheapest first',
    );

    // Robustness: unavailable hotel, sold-out rate, mixed currencies, junk.
    assertEqual(
      parseAvailability({ hotels: { 259: { response_type: 'unavailable' } } }, 5).length,
      0,
      'unavailable → no rates',
    );
    assertEqual(
      bodyErrors({ hotels: { 259: { response_type: 'unavailable' } } })[0],
      'Djubo says the hotel is unavailable.',
      'unavailable explained',
    );
    const soldOut = structuredClone(FIXTURE) as {
      hotels: Record<
        string,
        { available: { room_rates: Record<string, { rooms_remaining: number }> } }
      >;
    };
    for (const rate of Object.values(soldOut.hotels['259'].available.room_rates))
      rate.rooms_remaining = 0;
    assertEqual(parseAvailability(soldOut, 5).length, 0, 'rooms_remaining 0 → dropped');
    const mixed = structuredClone(FIXTURE) as {
      hotels: Record<
        string,
        {
          available: {
            room_rates: Record<
              string,
              { line_items: Array<{ price: { currency_of_charge_price: { currency: string } } }> }
            >;
          };
        }
      >;
    };
    mixed.hotels['259'].available.room_rates[
      '2'
    ].line_items[1].price.currency_of_charge_price.currency = 'USD';
    assertEqual(parseAvailability(mixed, 5).length, 6, 'mixed-currency rate dropped');
    assertEqual(parseAvailability({ unexpected: true }, 5).length, 0, 'unknown shape → no rates');
    assertEqual(parseAvailability(null, 5).length, 0, 'null → no rates');
    assertEqual(
      bodyErrors({ errors: [{ message: 'Hotel not found' }] })[0],
      'Hotel not found',
      'body errors read',
    );

    // ── HTTP client against a fake Djubo ───────────────────────────────────
    let mode: 'ok' | 'error' | '500' | 'slow' = 'ok';
    let seen: { auth?: string; body?: unknown } = {};
    const server: Server = createServer((request: IncomingMessage, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      request.on('end', () => {
        seen = { auth: request.headers.authorization, body: JSON.parse(raw || 'null') };
        if (mode === 'slow') return setTimeout(() => response.end('{}'), 2_000);
        response.setHeader('content-type', 'application/json');
        if (mode === '500') {
          response.statusCode = 500;
          return response.end(JSON.stringify({ message: `bad token ${CREDENTIALS.apiKey}` }));
        }
        response.end(
          JSON.stringify(mode === 'error' ? { errors: [{ message: 'Invalid hotel' }] } : FIXTURE),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const saved = process.env.DJUBO_BASE_URL;
    process.env.DJUBO_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/djubo-direct/`;
    try {
      const client = new HttpDjuboClient(new ConfigService());
      const live = await client.availability(CREDENTIALS, STAY, AbortSignal.timeout(5_000));
      assertEqual(live.length, 7, 'client parses the response');
      assertEqual(seen.auth, 'DJUBO-TOKEN djubo-secret-token', 'DJUBO-TOKEN header');
      assertEqual(
        (seen.body as { hotels: Array<{ partner_hotel_code: string }> }).hotels[0]
          .partner_hotel_code,
        '259',
        'body sent',
      );

      mode = '500';
      const cached = await client.availability(CREDENTIALS, STAY, AbortSignal.timeout(5_000));
      assertEqual(cached.length, 7, 'same stay within a minute is served from cache');
      const failed = await client
        .availability(CREDENTIALS, STAY, AbortSignal.timeout(5_000), { fresh: true })
        .then(
          () => null,
          (error: Error) => error,
        );
      assert(failed?.message.includes('HTTP 500'), 'HTTP 500 throws');
      assert(!failed?.message.includes(CREDENTIALS.apiKey), 'token redacted from errors');

      mode = 'error';
      const probe = await client.probe(CREDENTIALS, STAY, AbortSignal.timeout(5_000));
      assertEqual(probe.errors[0], 'Invalid hotel', 'probe shows Djubo’s error');

      // The provider turns every failure into "no quote", never a throw.
      const provider = createDjuboProvider(
        CREDENTIALS,
        {
          availability: (credentials, request, signal) =>
            client.availability(credentials, request, signal, { fresh: true }),
        },
        { timeoutMs: 500 },
      );
      assertEqual((await provider.requestOptions!(STAY)).length, 0, 'error body → no options');
      mode = 'slow';
      assertEqual(await provider.requestQuote(STAY), null, 'timeout → no quote');
      mode = 'ok';
      const offered = await provider.requestOptions!(STAY);
      // Every room in every meal plan Djubo offers, grouped by room.
      assertEqual(offered.length, 7, 'each room in each meal plan offered');
      assertEqual(
        offered
          .slice(0, 3)
          .map((option) => optionLabel(option))
          .join(' | '),
        'Dlx · Room only | Dlx · With breakfast | Dlx · Breakfast & dinner',
        'meal plans named for guests, cheapest first within the room',
      );
      assertEqual(offered[1].nightlyRate, 3842.86, 'breakfast plan has its own rate');
      assert(offered[0].photos?.[0]?.startsWith('https://'), 'photos carried to the quote');
      const named = await provider.requestQuote({ ...STAY, roomName: 'Dlx with Balcony' });
      assertEqual(named?.nightlyRate, 4128.57, 'named room quoted');
    } finally {
      if (saved === undefined) delete process.env.DJUBO_BASE_URL;
      else process.env.DJUBO_BASE_URL = saved;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // ── Meal plans ─────────────────────────────────────────────────────────
    assertEqual(mealPlanLabel('Best available rate with CP meal plan'), 'With breakfast', 'CP');
    assertEqual(
      mealPlanLabel('Best available rate with MAP meal plan'),
      'Breakfast & dinner',
      'MAP',
    );
    assertEqual(mealPlanLabel('AP - all inclusive'), 'All meals', 'AP');
    assertEqual(mealPlanLabel('Long stay offer'), 'Long stay offer', 'unknown plan keeps its name');
    assertEqual(
      optionLabel({ roomName: 'Dlx', ratePlanName: null }),
      'Dlx',
      'no plan → room only label',
    );

    // ── Text above the cards ───────────────────────────────────────────────
    {
      const quote: StayQuote = {
        quote: {
          provider: 'djubo',
          quoteId: 'q',
          roomName: 'Dlx',
          nightlyRate: 2880.95,
          currency: 'INR',
          quotedAt: new Date(),
        },
        options: [
          {
            provider: 'djubo',
            quoteId: 'a',
            roomName: 'Dlx',
            ratePlanName: 'EP meal plan',
            nightlyRate: 2880.95,
            currency: 'INR',
            quotedAt: new Date(),
          },
          {
            provider: 'djubo',
            quoteId: 'b',
            roomName: 'Dlx with Balcony',
            ratePlanName: 'EP meal plan',
            nightlyRate: 3357.14,
            currency: 'INR',
            quotedAt: new Date(),
          },
          {
            provider: 'djubo',
            quoteId: 'c',
            roomName: 'Dlx with pantry',
            ratePlanName: 'CP meal plan',
            nightlyRate: 3357.14,
            currency: 'INR',
            quotedAt: new Date(),
          },
        ],
        roomChosen: false,
        showRate: true,
      };
      const stay = { checkIn: '2027-01-10', checkOut: '2027-01-12', adults: 2 };
      const short = 'Here are the rooms for 10 to 12 Jan. Tap Book now on the one you like.';
      assertEqual(roomsIntro(short, quote, stay), short, 'a short intro is kept');
      const long =
        'Available: Dlx · Room only (INR 2880.95/night), Dlx with Balcony · Room only (INR 3357.14/night), Dlx with pantry · With breakfast (INR 3357.14/night).';
      assertEqual(
        roomsIntro(long, quote, stay),
        'Here are the rooms available for 10 Jan 2027 to 12 Jan 2027 (2 adults). Tap Book now on the one you like.',
        'a reply listing the options becomes one line',
      );
      assert(
        !roomsIntro('These rooms are shown on the booking page.', quote, stay).includes(
          'booking page',
        ),
        'no made-up booking page',
      );
    }

    // ── Room cards ─────────────────────────────────────────────────────────
    const offers = options.map((rate) => ({
      provider: 'djubo',
      quoteId: rate.quoteRef,
      roomName: rate.roomName,
      nightlyRate: rate.nightlyRate,
      currency: rate.currency,
      quotedAt: new Date(),
      photos: rate.photos,
      description: rate.description,
    }));
    const stayQuote: StayQuote = {
      quote: offers[0],
      options: offers,
      roomChosen: false,
      showRate: true,
    };
    const choices = roomChoices(stayQuote, 'Three rooms are free for 20-25 Dec.');
    assert(choices, 'three rooms → choices');
    assertEqual(choices.content.kind, 'rooms', 'rooms payload');
    assert(
      choices.content.cards[0].subtitle.startsWith('₹3,466.66 / night'),
      'readable rate on the card',
    );
    assertEqual(choices.options[1].value, 'Book the Dlx with Balcony', 'tap value');
    assertEqual(
      roomChoices({ ...stayQuote, roomChosen: true }, 'x'),
      null,
      'room already chosen → no cards',
    );
    assertEqual(
      roomChoices({ ...stayQuote, options: [offers[0]] }, 'x'),
      null,
      'one room → no cards',
    );
    const hidden = roomChoices({ ...stayQuote, showRate: false }, 'x');
    assert(
      !/INR|₹/.test(hidden?.content.cards[0].subtitle ?? ''),
      'no rate on cards when prices are hidden',
    );
    assertEqual(
      readContentPayload({ content: choices.content })?.kind,
      'rooms',
      'rooms payload reads back',
    );

    // WhatsApp: an interactive carousel (no message template), "Book now" buttons.
    const wa = planRich(choices.content, 'Three rooms are free.', WHATSAPP_RICH_LIMITS);
    assert(wa, 'WhatsApp plan');
    const carousel = wa.messages[0];
    assert(carousel.kind === 'cards', 'first message is the carousel');
    assertEqual(carousel.buttonLabel, 'Book now', 'Book now button');
    assertEqual(carousel.cards.length, 3, 'one card per room');
    const payload = buildRichPayload('919999900000', carousel) as {
      type: string;
      interactive: { type: string; body: { text: string } };
    };
    assertEqual(payload.type, 'interactive', 'interactive message, not a template');
    assertEqual(payload.interactive.type, 'carousel', 'carousel');
    assert(
      payload.interactive.body.text.includes('Three rooms are free'),
      'reply is the carousel body',
    );
    assertEqual(
      wa.stored?.options?.[2]?.value,
      'Book the Dlx with pantry',
      'tap resolves to the room',
    );

    const ig = planRich(choices.content, 'Three rooms are free.', INSTAGRAM_RICH_LIMITS);
    assertEqual(
      ig?.messages.map((message) => message.kind).join(','),
      'text,cards',
      'Instagram: text then cards',
    );

    const noPhoto = roomChoices(
      { ...stayQuote, options: [offers[0], { ...offers[1], photos: [] }] },
      'x',
    );
    assertEqual(
      planRich(noPhoto!.content, 'x', WHATSAPP_RICH_LIMITS),
      null,
      'a room without a photo → list fallback',
    );

    // ── Tap back to a room ─────────────────────────────────────────────────
    assertEqual(
      pickedRoom('Book the Dlx with Balcony'),
      'Dlx with Balcony',
      'Book now names the room',
    );
    assertEqual(pickedRoom("I'd like the Dlx"), 'Dlx', 'older Select wording still works');
    assertEqual(pickedRoom('I would like a room'), null, 'ordinary text is not a tap');

    // ── Fact check: any offered rate passes, others don't ──────────────────
    const facts = (reply: string) =>
      checkFacts(reply, { quote: stayQuote, showPrices: true, nights: 5 });
    assert(
      facts('Dlx is INR 3,466.66 and the balcony room INR 4,128.57 per night.').ok,
      'offered rates pass',
    );
    assert(facts('Dlx comes to INR 17,333.30 for the five nights.').ok, 'stay total passes');
    assert(!facts('Dlx is INR 2,999 per night.').ok, 'invented rate caught');
  },
};
