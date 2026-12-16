import { Injectable, Logger } from '@nestjs/common';
import type {
  Hotel,
  InventoryDay,
  RateDay,
  RatePlan,
  RoomType,
} from '../../generated/prisma-mongo';
import { ConfigService } from '../../config/config.service';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import {
  CalendarRepository,
  RoomSetupRepository,
} from '../../prisma/mongo/repositories/direct-booking.repository';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import type { ProviderHandle, ProviderQuote, StayRequest } from '../provider';
import { todayIn } from '../stay';
import { addDays, daysBetween, isValidDate, nightsOf } from './dates';
import { capacityProblem, MAX_CHILD_AGE, type RoomGuests } from './guests';
import { readPolicy, type BookingPolicy } from './policy';
import { priceRoom, sumRooms, type NightOverride, type PricedRoom } from './pricing';

/**
 * Live quotes from the Mehmaan booking engine (hotel.provider.type = 'direct'),
 * in the same ProviderHandle shape the Djubo adapter returns, so the assistant
 * shows the hotel's own room types as room cards with prices.
 *
 * Read-only: nothing is held or booked here. A stay the engine cannot price
 * (setup missing, booking requests switched off, outside the booking window,
 * no room fits the party, sold out or closed) gives no options, and the guest
 * gets the enquiry path instead, exactly as with an unconnected provider.
 */

export interface DirectQuote extends ProviderQuote {
  providerRoomId: string;
  ratePlanId: string;
}

/** Everything one quote needs, already loaded. */
export interface DirectQuoteInput {
  request: StayRequest;
  /** Ages of the children, when the guest gave them; unknown ages pay the child rate. */
  childAges?: number[] | null;
  policy: BookingPolicy;
  today: string;
  roomTypes: RoomType[];
  ratePlans: RatePlan[];
  inventory: InventoryDay[];
  rateDays: RateDay[];
  /** Photo URLs by stored file id. */
  photoUrls: ReadonlyMap<string, string>;
  now?: Date;
}

/** Most cards a WhatsApp carousel takes. */
const MAX_OPTIONS = 10;

const rupees = (paise: number) => Math.round(paise) / 100;

/**
 * Every bookable room type and rate plan for the stay, priced. Grouped by room
 * (cheapest room first), cheapest plan first within a room, at most 10.
 * Pure: the caller loads the rows.
 */
export function directOptions(input: DirectQuoteInput): DirectQuote[] {
  const { request, policy, today } = input;
  if (!policy.enabled) return [];
  if (!isValidDate(request.checkIn) || !isValidDate(request.checkOut)) return [];
  const nights = nightsOf(request.checkIn, request.checkOut);
  if (!nights.length || nights.length > policy.maxNights) return [];
  if (request.checkIn < today) return [];
  if (daysBetween(today, request.checkIn) > policy.bookingWindowDays) return [];

  const roomCount = request.rooms ?? 1;
  const adults = request.adults ?? 0;
  if (roomCount < 1 || roomCount > policy.maxRoomsPerBooking || adults < roomCount) return [];

  const parties = splitGuests(
    adults,
    childAgesFor(request.children ?? 0, input.childAges, policy),
    roomCount,
  );

  const inventory = new Map(input.inventory.map((d) => [`${d.roomTypeId}|${d.date}`, d]));
  const overrides = new Map<string, Map<string, NightOverride>>();
  for (const day of input.rateDays) {
    const plan = overrides.get(day.ratePlanId) ?? new Map<string, NightOverride>();
    plan.set(day.date, day);
    overrides.set(day.ratePlanId, plan);
  }

  const quotedAt = input.now ?? new Date();
  const results: Array<{ room: RoomType; order: number; quote: DirectQuote }> = [];

  input.roomTypes.forEach((room, order) => {
    if (!room.active) return;
    if (parties.some((party) => capacityProblem(party, room, policy.child))) return;

    const free = Math.min(
      ...nights.map((date) => inventory.get(`${room.id}|${date}`)?.available ?? room.totalUnits),
    );
    if (free < roomCount) return;

    const plans = input.ratePlans.filter((p) => p.active && p.roomTypeId === room.id);

    for (const plan of plans) {
      const priced: PricedRoom[] = [];
      for (const guests of parties) {
        const result = priceRoom({
          plan,
          overrides: overrides.get(plan.id) ?? new Map(),
          baseOccupancy: room.baseOccupancy,
          childPolicy: policy.child,
          guests,
          checkIn: request.checkIn,
          checkOut: request.checkOut,
        });
        if (!result.ok) break;
        priced.push(result.room);
      }
      if (priced.length !== parties.length) continue;

      const totals = sumRooms(priced);
      results.push({
        room,
        order,
        quote: {
          provider: 'direct',
          quoteId: `${room.id}:${plan.id}:${request.checkIn}:${request.checkOut}`,
          providerRoomId: room.id,
          ratePlanId: plan.id,
          roomName: room.name,
          // Per room per night, before GST, as the assistant states it.
          nightlyRate: rupees(totals.subtotal / (nights.length * roomCount)),
          nightlyRateInclTax: rupees(totals.total / (nights.length * roomCount)),
          currency: 'INR',
          quotedAt,
          photos: room.photoFileIds.flatMap((id) => input.photoUrls.get(id) ?? []),
          description: room.description ?? null,
          // The hotel's own rate plan name, shown on the card: "Deluxe · With breakfast".
          ratePlanName: plan.name,
          totalPrice: rupees(totals.total),
          bookingUrl: null,
          roomsRemaining: free,
        },
      });
    }
  });

  const roomFrom = new Map<string, number>();
  for (const { room, quote } of results) {
    roomFrom.set(room.id, Math.min(roomFrom.get(room.id) ?? Infinity, quote.nightlyRate));
  }
  return results
    .sort(
      (a, b) =>
        roomFrom.get(a.room.id)! - roomFrom.get(b.room.id)! ||
        a.order - b.order ||
        a.quote.nightlyRate - b.quote.nightlyRate,
    )
    .slice(0, MAX_OPTIONS)
    .map((r) => r.quote);
}

/**
 * One age per child. Ages the guest gave are used when they match the count;
 * otherwise each child is priced in the paying band (the hotel's child rate),
 * so a quote never comes out below what the hotel will charge.
 */
export function childAgesFor(
  children: number,
  given: number[] | null | undefined,
  policy: BookingPolicy,
): number[] {
  if (children <= 0) return [];
  const valid = (given ?? []).filter((a) => Number.isInteger(a) && a >= 0 && a <= MAX_CHILD_AGE);
  if (valid.length === children) return valid;
  const paying = Math.min(policy.child.freeUnderAge, policy.child.childMaxAge);
  return Array.from({ length: children }, () => paying);
}

/** Spreads the party over the rooms as evenly as possible, adults first. */
export function splitGuests(adults: number, childAges: number[], rooms: number): RoomGuests[] {
  const parties: RoomGuests[] = Array.from({ length: rooms }, (_, i) => ({
    adults: Math.floor(adults / rooms) + (i < adults % rooms ? 1 : 0),
    childAges: [],
  }));
  // Children go to the rooms with the fewest guests so far.
  for (const age of [...childAges].sort((a, b) => b - a)) {
    const target = parties.reduce((best, p) =>
      p.adults + p.childAges.length < best.adults + best.childAges.length ? p : best,
    );
    target.childAges.push(age);
  }
  return parties;
}

/** Loads a hotel's setup for a stay and answers with direct quotes. */
@Injectable()
export class DirectQuoteService {
  private readonly logger = new Logger(DirectQuoteService.name);

  constructor(
    private readonly rooms: RoomSetupRepository,
    private readonly calendar: CalendarRepository,
    private readonly files: ContentRepository,
    private readonly hotels: HotelRepository,
    private readonly config: ConfigService,
  ) {}

  /** The booking engine as a provider for this hotel. */
  provider(
    hotel: Pick<Hotel, 'id'> & Partial<Pick<Hotel, 'bookingPolicy' | 'timezone'>>,
    childAges?: number[] | null,
  ): ProviderHandle {
    const options = (request: StayRequest) => this.options(hotel, request, childAges);
    return {
      type: 'direct',
      connected: true,
      requestOptions: options,
      async requestQuote(request: StayRequest): Promise<DirectQuote | null> {
        const all = await options(request);
        const wanted = request.roomName?.trim().toLowerCase();
        return (
          (wanted && all.find((o) => o.roomName?.trim().toLowerCase() === wanted)) || all[0] || null
        );
      },
    };
  }

  async options(
    hotelRef: Pick<Hotel, 'id'> & Partial<Pick<Hotel, 'bookingPolicy' | 'timezone'>>,
    request: StayRequest,
    childAges?: number[] | null,
  ): Promise<DirectQuote[]> {
    const hotel =
      hotelRef.timezone !== undefined && hotelRef.bookingPolicy !== undefined
        ? (hotelRef as Pick<Hotel, 'id' | 'bookingPolicy' | 'timezone'>)
        : await this.hotels.findById(hotelRef.id);
    if (!hotel) return [];
    const policy = readPolicy(hotel);
    if (!policy.enabled || !isValidDate(request.checkIn) || !isValidDate(request.checkOut)) {
      return [];
    }
    const lastNight = addDays(request.checkOut, -1);
    if (lastNight < request.checkIn) return [];

    const [roomTypes, ratePlans] = await Promise.all([
      this.rooms.listRoomTypes(hotel.id),
      this.rooms.listRatePlans(hotel.id),
    ]);
    const liveRooms = roomTypes.filter((r) => r.active);
    const livePlans = ratePlans.filter((p) => p.active);
    if (!liveRooms.length || !livePlans.length) return [];

    const [inventory, rateDays, photos] = await Promise.all([
      this.calendar.listInventory(
        hotel.id,
        liveRooms.map((r) => r.id),
        request.checkIn,
        lastNight,
      ),
      this.calendar.listRateDays(
        hotel.id,
        livePlans.map((p) => p.id),
        request.checkIn,
        lastNight,
      ),
      this.files.listFiles(hotel.id, [...new Set(liveRooms.flatMap((r) => r.photoFileIds))]),
    ]);

    const options = directOptions({
      request,
      childAges,
      policy,
      today: todayIn(hotel.timezone),
      roomTypes: liveRooms,
      ratePlans: livePlans,
      inventory,
      rateDays,
      photoUrls: new Map(
        photos
          .filter((f) => f.kind === 'image')
          .map((f) => [f.id, this.config.mediaUrl(f.id, f.originalName)]),
      ),
    });
    this.logger.debug(
      `Direct quote ${hotel.id} ${request.checkIn}→${request.checkOut}: ${options.length} option(s)`,
    );
    return options;
  }
}
