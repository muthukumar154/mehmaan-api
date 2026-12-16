import { Logger } from '@nestjs/common';
import type { DjuboCredentials } from '../hotels/hotel-secret.service';
import type { ProviderHandle, ProviderQuote, StayRequest } from './provider';

/**
 * Djubo availability and rates: read-only quoting, nothing else.
 *
 * The HTTP calls sit behind `DjuboClient` (HttpDjuboClient in djubo.client.ts,
 * registered under DJUBO_CLIENT), so evaluations can swap in a fake.
 *
 * Whatever the client does, the handle keeps the provider rule: a failure, a
 * timeout or an empty answer is "no quote", never "sold out" and never an
 * error that costs the guest their reply.
 */

export const DJUBO_CLIENT = Symbol('DJUBO_CLIENT');

/** One priced, available room for a stay, as the client returns it. */
export interface DjuboRate {
  roomId: string;
  roomName: string;
  ratePlanId?: string | null;
  nightlyRate: number;
  currency: string;
  /** Djubo's own reference for this price, kept so staff can find it there. */
  quoteRef: string;
  /** Room photo URLs (https only), best first. */
  photos?: string[];
  description?: string | null;
  ratePlanName?: string | null;
  /** Price for the whole stay and party including tax, when Djubo gives one. */
  totalPrice?: number | null;
  /** Djubo booking-engine link for this exact rate (https). */
  bookingUrl?: string | null;
  roomsRemaining?: number | null;
}

/** The transport; HttpDjuboClient in production. */
export interface DjuboClient {
  availability(
    credentials: DjuboCredentials,
    request: StayRequest,
    signal: AbortSignal,
  ): Promise<DjuboRate[]>;
}

export interface DjuboQuote extends ProviderQuote {
  providerRoomId: string;
  ratePlanId: string | null;
}

/** Djubo prices in real time; 8 s still leaves room for the reply. */
const QUOTE_TIMEOUT_MS = 8_000;
const logger = new Logger('DjuboProvider');

export function createDjuboProvider(
  credentials: DjuboCredentials,
  client: DjuboClient,
  options: { timeoutMs?: number; now?: () => Date } = {},
): ProviderHandle {
  const timeoutMs = options.timeoutMs ?? QUOTE_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());

  /** One availability call with the timeout; any failure is "no rates". */
  async function fetchRates(request: StayRequest): Promise<DjuboRate[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([
        client.availability(credentials, request, controller.signal),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener('abort', () =>
            reject(new Error(`timed out after ${timeoutMs}ms`)),
          ),
        ),
      ]);
    } catch (error) {
      logger.warn(`Djubo quote failed: ${(error as Error).message}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  const toQuote = (rate: DjuboRate): DjuboQuote => ({
    provider: 'djubo',
    quoteId: rate.quoteRef,
    providerRoomId: rate.roomId,
    ratePlanId: rate.ratePlanId ?? null,
    roomName: rate.roomName,
    nightlyRate: rate.nightlyRate,
    currency: rate.currency,
    quotedAt: now(),
    photos: rate.photos ?? [],
    description: rate.description ?? null,
    ratePlanName: rate.ratePlanName ?? null,
    totalPrice: rate.totalPrice ?? null,
    bookingUrl: rate.bookingUrl ?? null,
    roomsRemaining: rate.roomsRemaining ?? null,
  });

  return {
    type: 'djubo',
    connected: true,
    async requestQuote(request: StayRequest): Promise<DjuboQuote | null> {
      const rate = pickRate(await fetchRates(request), request.roomName);
      return rate ? toQuote(rate) : null;
    },
    async requestOptions(request: StayRequest): Promise<DjuboQuote[]> {
      return rateOptions(await fetchRates(request)).map(toQuote);
    },
  };
}

/** The cheapest valid rate of each room, cheapest room first. */
export function roomOptions(rates: DjuboRate[]): DjuboRate[] {
  const best = new Map<string, DjuboRate>();
  for (const rate of validRates(rates)) {
    const key = rate.roomName.trim().toLowerCase();
    const current = best.get(key);
    if (!current || rate.nightlyRate < current.nightlyRate) best.set(key, rate);
  }
  return [...best.values()].sort((a, b) => a.nightlyRate - b.nightlyRate);
}

/** Most cards a WhatsApp carousel takes. */
const MAX_OPTIONS = 10;

/**
 * Every room in every meal plan (its cheapest rate for that plan), grouped by
 * room, cheapest room first and cheapest plan first within a room. At most 10.
 */
export function rateOptions(rates: DjuboRate[]): DjuboRate[] {
  const best = new Map<string, DjuboRate>();
  for (const rate of validRates(rates)) {
    const plan = (rate.ratePlanId ?? rate.ratePlanName ?? '').toString().trim().toLowerCase();
    const key = `${rate.roomName.trim().toLowerCase()}|${plan}`;
    const current = best.get(key);
    if (!current || rate.nightlyRate < current.nightlyRate) best.set(key, rate);
  }
  const roomFrom = new Map<string, number>();
  for (const rate of best.values()) {
    const room = rate.roomName.trim().toLowerCase();
    roomFrom.set(room, Math.min(roomFrom.get(room) ?? Infinity, rate.nightlyRate));
  }
  const room = (rate: DjuboRate) => rate.roomName.trim().toLowerCase();
  return [...best.values()]
    .sort(
      (a, b) =>
        roomFrom.get(room(a))! - roomFrom.get(room(b))! ||
        room(a).localeCompare(room(b)) ||
        a.nightlyRate - b.nightlyRate,
    )
    .slice(0, MAX_OPTIONS);
}

function validRates(rates: DjuboRate[]): DjuboRate[] {
  return rates.filter(
    (rate) =>
      Number.isFinite(rate.nightlyRate) &&
      rate.nightlyRate > 0 &&
      rate.currency?.trim() &&
      rate.roomName?.trim(),
  );
}

/**
 * The room the guest named if Djubo offers it, otherwise the cheapest valid
 * rate. A rate that is not a positive finite number is dropped, not trusted.
 */
export function pickRate(rates: DjuboRate[], roomName: string | null): DjuboRate | null {
  const valid = validRates(rates);
  if (!valid.length) return null;

  const wanted = roomName?.trim().toLowerCase();
  if (wanted) {
    const named = valid.find((rate) => rate.roomName.trim().toLowerCase() === wanted);
    if (named) return named;
  }
  return [...valid].sort((a, b) => a.nightlyRate - b.nightlyRate)[0];
}
