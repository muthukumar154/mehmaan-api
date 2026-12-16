/**
 * The seam for a real booking provider (Djubo).
 *
 * This milestone must never confirm availability or a rate, so the only
 * implementation that exists is enquiry-only: it answers "no quote" honestly
 * instead of pretending. When Djubo credentials are added, an adapter
 * implements ProviderHandle and `providerFor` returns it; nothing above this
 * file has to change.
 *
 * No Djubo token is read or stored here. A hotel whose `provider.type` says
 * `djubo` is still treated as unconnected until an adapter is wired on purpose,
 * because a type label is not a credential.
 */
import type { Hotel } from '../generated/prisma-mongo';
import type { StaySlots } from './stay';

/** A stay the guest has fully described, in the shape a provider expects. */
export interface StayRequest {
  checkIn: string;
  checkOut: string;
  adults: number | null;
  children: number | null;
  rooms: number | null;
  roomName: string | null;
}

/** What a provider returns when it can actually price a stay. */
export interface ProviderQuote {
  provider: string;
  /** The provider's own id, kept so staff can amend the booking there. */
  quoteId: string;
  roomName: string | null;
  nightlyRate: number;
  currency: string;
  quotedAt: Date;
  /** Room photos from the provider (https), for room cards. */
  photos?: string[];
  description?: string | null;
  ratePlanName?: string | null;
  /** Whole stay including tax, when the provider gives it. */
  totalPrice?: number | null;
  /** Per room per night including tax, when the provider gives it. */
  nightlyRateInclTax?: number | null;
  /** The provider's own booking page for this exact rate and stay (https). */
  bookingUrl?: string | null;
  /** Rooms of this type still free for the stay, when the provider says. */
  roomsRemaining?: number | null;
}

export interface ProviderHandle {
  /** `none` for enquiry-only, `djubo` once that adapter exists. */
  readonly type: string;
  /** True only when this hotel can really answer availability and rates. */
  readonly connected: boolean;
  /** Null means "cannot quote", never "sold out". */
  requestQuote(request: StayRequest): Promise<ProviderQuote | null>;
  /**
   * Every room available for the stay, one entry per room at its cheapest
   * rate, cheapest first. Empty means "cannot say", never "sold out".
   */
  requestOptions?(request: StayRequest): Promise<ProviderQuote[]>;
}

/**
 * The only implementation for now. It answers "no quote" rather than inventing
 * one; the zero-argument function is still assignable to the interface.
 */
const enquiryOnly: ProviderHandle = {
  type: 'none',
  connected: false,
  requestQuote: () => Promise.resolve(null),
};

/**
 * The provider for this hotel. Always enquiry-only for now; a `djubo` label is
 * not enough to switch this until the adapter and its secrets exist.
 */
export function providerFor(_hotel: Pick<Hotel, 'provider'>): ProviderHandle {
  void _hotel;
  return enquiryOnly;
}

/**
 * Whether the assistant may quote a rate at all. Both a connected provider and
 * the hotel's `showPrices` flag must agree: a hotel can connect a provider and
 * still ask the bot not to talk money.
 */
export function canQuote(hotel: Pick<Hotel, 'provider'>): boolean {
  return providerFor(hotel).connected && hotel.provider.showPrices;
}

/** Builds a request only from a complete stay; partial stays are not quoted. */
export function stayRequest(stay: StaySlots, roomName: string | null): StayRequest | null {
  if (!stay.checkIn || !stay.checkOut) return null;
  return {
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    adults: stay.adults,
    children: stay.children,
    rooms: stay.rooms,
    roomName,
  };
}
