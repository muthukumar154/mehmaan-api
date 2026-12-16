import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { providerPhotoUrl } from './provider-photo.controller';
import type { DjuboCredentials } from '../hotels/hotel-secret.service';
import type { DjuboClient, DjuboRate } from './djubo.adapter';
import type { StayRequest } from './provider';

/**
 * Djubo Direct availability over HTTP: `POST {DJUBO_BASE_URL}/availability`
 * with `Authorization: DJUBO-TOKEN <token>`. Read-only; never books.
 *
 * The request follows the curl Djubo shared. The response is parsed by
 * `parseAvailability`, which keeps only well-formed, positively priced rates;
 * anything it does not recognise yields no rates, so the guest gets the
 * enquiry path rather than a wrong price.
 *
 * Rates are cached for a minute per hotel and stay, so one conversation
 * does not call Djubo on every turn.
 */

const CACHE_MS = 60_000;
const CACHE_MAX = 500;

export class DjuboApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'DjuboApiError';
  }
}

@Injectable()
export class HttpDjuboClient implements DjuboClient {
  private readonly logger = new Logger(HttpDjuboClient.name);
  private readonly cache = new Map<string, { at: number; rates: DjuboRate[] }>();

  constructor(private readonly config: ConfigService) {}

  async availability(
    credentials: DjuboCredentials,
    request: StayRequest,
    signal: AbortSignal,
    options: { fresh?: boolean } = {},
  ): Promise<DjuboRate[]> {
    const body = availabilityBody(credentials, request);
    const key = cacheKey(credentials, body);
    const hit = this.cache.get(key);
    if (!options.fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.rates;

    const { json } = await this.post(credentials, body, signal);
    const rates = this.servePhotos(parseAvailability(json, nightsOf(request)));
    this.remember(key, rates);
    return rates;
  }

  /** The raw call, for the admin "Test Djubo" box: rates plus Djubo's own errors. */
  async probe(
    credentials: DjuboCredentials,
    request: StayRequest,
    signal: AbortSignal,
  ): Promise<{ rates: DjuboRate[]; errors: string[]; status: number }> {
    const body = availabilityBody(credentials, request);
    const { json, status } = await this.post(credentials, body, signal, {
      throwOnBodyError: false,
    });
    return {
      rates: this.servePhotos(parseAvailability(json, nightsOf(request))),
      errors: bodyErrors(json),
      status,
    };
  }

  /** Djubo photos go out through our photo route, which gives them an image type WhatsApp accepts. */
  private servePhotos(rates: DjuboRate[]): DjuboRate[] {
    const base = this.config.appBaseUrl;
    return rates.map((rate) =>
      rate.photos?.length
        ? { ...rate, photos: rate.photos.map((photo) => providerPhotoUrl(base, photo)) }
        : rate,
    );
  }

  private async post(
    credentials: DjuboCredentials,
    body: AvailabilityBody,
    signal: AbortSignal,
    options: { throwOnBodyError?: boolean } = {},
  ): Promise<{ json: unknown; status: number }> {
    let response: Response;
    try {
      response = await fetch(`${this.config.djuboBaseUrl}/availability`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `DJUBO-TOKEN ${credentials.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new DjuboApiError(`Could not reach Djubo: ${(error as Error).message}`, 0);
    }
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const reason = bodyErrors(json)[0] ?? (text.slice(0, 200) || response.statusText);
      throw new DjuboApiError(
        `Djubo HTTP ${response.status}: ${redact(reason, credentials)}`,
        response.status,
      );
    }
    if (json === null) throw new DjuboApiError('Djubo returned no JSON.', response.status);
    const errors = bodyErrors(json);
    if (options.throwOnBodyError !== false && errors.length && !hasRates(json)) {
      throw new DjuboApiError(`Djubo: ${redact(errors.join('; '), credentials)}`, response.status);
    }
    return { json, status: response.status };
  }

  private remember(key: string, rates: DjuboRate[]): void {
    if (this.cache.size >= CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { at: Date.now(), rates });
  }
}

// ── request ──────────────────────────────────────────────────────────────

export interface AvailabilityBody {
  start_date: string;
  end_date: string;
  party: Array<{ adults: number; childrens: number }>;
  requested_payload: {
    categories: Record<string, boolean>;
    category_modifiers: Record<string, boolean>;
  };
  hotels: Array<{ ta_hotel_id: number; partner_hotel_code: string }>;
}

/**
 * One party entry per room: adults spread as evenly as possible (at least one
 * per room), children on the first room.
 */
export function availabilityBody(
  credentials: DjuboCredentials,
  request: StayRequest,
): AvailabilityBody {
  const adults = Math.max(1, request.adults ?? 2);
  const rooms = Math.min(Math.max(1, request.rooms ?? 1), adults);
  const children = Math.max(0, request.children ?? 0);
  const party = Array.from({ length: rooms }, (_, index) => ({
    adults: Math.floor(adults / rooms) + (index < adults % rooms ? 1 : 0),
    childrens: index === 0 ? children : 0,
  }));
  return {
    start_date: request.checkIn,
    end_date: request.checkOut,
    party,
    requested_payload: {
      categories: {
        room_type_details: true,
        rate_plan_details: true,
        room_rate_details: true,
        hotel_details: true,
      },
      category_modifiers: {
        partner_booking_data: true,
        real_time_pricing: true,
        multiple_room_rates: true,
        photos: true,
        text: true,
      },
    },
    hotels: [
      { ta_hotel_id: Number(credentials.taHotelId), partner_hotel_code: credentials.djuboHotelId },
    ],
  };
}

// ── response ─────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/**
 * Turns Djubo's availability answer into priced rooms.
 *
 * Shape (verified against a real response, see
 * scripts/eval/fixtures/djubo-availability.json):
 *   hotels: { "<partner_hotel_code>": { response_type: "available",
 *     available: { room_types, rate_plans, room_rates } } }
 *   room_rates[k] = { room_type_key, rate_plan_key, url, rooms_remaining,
 *     line_items: [{ type: "rate" | "tax", price: { currency_of_charge_price:
 *       { amount, currency } } }], partner_data }
 * Amounts are for the whole stay. The nightly rate is the "rate" items over
 * the nights, before tax; totalPrice includes tax. A list of hotels and
 * TripAdvisor-style final_price_at_booking are accepted too. Anything
 * unrecognised yields no rates (no quote), never an invented price.
 */
export function parseAvailability(json: unknown, nights: number): DjuboRate[] {
  const rates: DjuboRate[] = [];
  for (const hotel of hotelsOf(json)) {
    if (!isAvailable(hotel)) continue;
    const body = asObject(hotel.available) ?? hotel;
    const roomTypes = asObject(body.room_types) ?? {};
    const ratePlans = asObject(body.rate_plans) ?? {};
    for (const [rateKey, raw] of entries(body.room_rates)) {
      const rate = asObject(raw);
      if (!rate) continue;
      const roomKey = text(rate.room_type_key);
      const room = roomKey ? asObject(roomTypes[roomKey]) : null;
      const planKey = text(rate.rate_plan_key);
      const plan = planKey ? asObject(ratePlans[planKey]) : null;
      const roomName = text(room?.name) ?? null;
      const price = priceOf(rate);
      if (!price || !roomName) continue;
      const remaining = typeof rate.rooms_remaining === 'number' ? rate.rooms_remaining : null;
      if (remaining !== null && remaining <= 0) continue;

      rates.push({
        roomId: roomKey ?? roomName,
        roomName,
        ratePlanId: planKey,
        ratePlanName: text(plan?.name),
        nightlyRate: nights > 0 ? round2(price.base / nights) : price.base,
        totalPrice: round2(price.total),
        currency: price.currency,
        quoteRef: text(rate.partner_data) ?? rateKey,
        photos: photosOf(room),
        description: text(room?.description) ?? null,
        bookingUrl: httpsUrl(rate.url),
        roomsRemaining: remaining,
      });
    }
  }
  return rates;
}

/** Stay price: base (room rate, before tax) and total (with tax), one currency. */
function priceOf(rate: Json): { base: number; total: number; currency: string } | null {
  const items = asArray(rate.line_items)
    .map(asObject)
    .filter((item): item is Json => Boolean(item));
  if (items.length) {
    let base = 0;
    let total = 0;
    let currency: string | null = null;
    for (const item of items) {
      const price = asObject(item.price);
      const charge =
        asObject(price?.currency_of_charge_price) ??
        asObject(price?.requested_currency_price) ??
        price;
      const amount = money(charge?.amount);
      const code = text(charge?.currency)?.toUpperCase() ?? null;
      if (amount === null || !code) continue;
      if (currency && code !== currency) return null; // mixed currencies: don't guess
      currency = code;
      total += amount;
      if (text(item.type) === 'rate') base += amount;
    }
    return currency && base > 0 ? { base, total, currency } : null;
  }
  const price = asObject(rate.final_price_at_booking) ?? asObject(rate.final_price_at_checkout);
  const amount = money(price?.amount);
  const currency = text(price?.currency)?.toUpperCase() ?? null;
  return amount && currency ? { base: amount, total: amount, currency } : null;
}

/** `hotels` is keyed by partner code in Djubo, a list in TripAdvisor's format. */
function hotelsOf(json: unknown): Json[] {
  const hotels = asObject(json)?.hotels;
  const list = Array.isArray(hotels) ? hotels : Object.values(asObject(hotels) ?? {});
  return list.map(asObject).filter((hotel): hotel is Json => Boolean(hotel));
}

function isAvailable(hotel: Json): boolean {
  const type = text(hotel.response_type);
  return !type || type === 'available';
}

/** Djubo/TripAdvisor problems: `errors: [{ message }]`, or a hotel that isn't available. */
export function bodyErrors(json: unknown): string[] {
  const root = asObject(json);
  if (!root) return [];
  const hotels = hotelsOf(json);
  const list = [...asArray(root.errors), ...hotels.flatMap((hotel) => asArray(hotel.errors))];
  const messages = list
    .map((entry) =>
      typeof entry === 'string'
        ? entry
        : (text(asObject(entry)?.message) ?? text(asObject(entry)?.error)),
    )
    .filter((message): message is string => Boolean(message));
  for (const hotel of hotels) {
    const type = text(hotel.response_type);
    if (type && type !== 'available' && !messages.length)
      messages.push(`Djubo says the hotel is ${type.replace(/_/g, ' ')}.`);
  }
  const single = text(root.error) ?? text(root.message);
  return single && !messages.length ? [single] : messages;
}

function hasRates(json: unknown): boolean {
  return hotelsOf(json).some(
    (hotel) => entries((asObject(hotel.available) ?? hotel).room_rates).length > 0,
  );
}

function httpsUrl(value: unknown): string | null {
  const url = text(value);
  return url && url.startsWith('https://') ? url : null;
}

function photosOf(room: Json | null): string[] {
  return asArray(room?.photos)
    .map((photo) => (typeof photo === 'string' ? photo : text(asObject(photo)?.url)))
    .filter((url): url is string => Boolean(url && url.startsWith('https://')))
    .slice(0, 5);
}

// ── helpers ──────────────────────────────────────────────────────────────

export function nightsOf(request: Pick<StayRequest, 'checkIn' | 'checkOut'>): number {
  const ms =
    Date.parse(`${request.checkOut}T00:00:00Z`) - Date.parse(`${request.checkIn}T00:00:00Z`);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 86_400_000) : 0;
}

function cacheKey(credentials: DjuboCredentials, body: AvailabilityBody): string {
  return JSON.stringify([
    credentials.taHotelId,
    credentials.djuboHotelId,
    body.start_date,
    body.end_date,
    body.party,
  ]);
}

function redact(message: string, credentials: DjuboCredentials): string {
  return credentials.apiKey ? message.split(credentials.apiKey).join('***') : message;
}

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** room_rates may be a keyed object (TripAdvisor) or a list. */
function entries(value: unknown): Array<[string, unknown]> {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item]);
  const object = asObject(value);
  return object ? Object.entries(object) : [];
}

function text(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function money(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value.replace(/,/g, '')) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
