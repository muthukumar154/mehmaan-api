import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import { HotelSecretService } from '../hotels/hotel-secret.service';
import { createDjuboProvider, DJUBO_CLIENT, type DjuboClient } from './djubo.adapter';
import { providerFor, stayRequest, type ProviderHandle, type ProviderQuote } from './provider';
import type { StaySlots } from './stay';
import { optionLabel } from './meal-plan';
import { DirectQuoteService } from './direct/direct-quote';

/**
 * Resolves a hotel's live booking provider and asks it for a quote.
 *
 * `providerFor` in provider.ts stays synchronous and enquiry-only. This service
 * is the only place a connected adapter can come from, and it needs all three:
 * a `djubo` provider type, decryptable credentials and a registered client.
 * Any one missing means enquiry-only. A `direct` hotel quotes from its own
 * Mehmaan booking engine setup (DirectQuoteService).
 */

type QuotedHotel = Pick<Hotel, 'id' | 'provider'> &
  Partial<Pick<Hotel, 'bookingPolicy' | 'timezone'>>;

type Quote = ProviderQuote & { providerRoomId?: string | null; ratePlanId?: string | null };

export interface StayQuote {
  /** The room the guest named if available, otherwise the cheapest. */
  quote: Quote;
  /** Every available room (one rate each, cheapest first); may be just `quote`. */
  options: Quote[];
  /** True when the guest named a room and it is among the options. */
  roomChosen: boolean;
  /** True only when the hotel lets the assistant state the nightly rate. */
  showRate: boolean;
}

@Injectable()
export class QuoteService {
  private readonly logger = new Logger(QuoteService.name);

  constructor(
    @Optional() private readonly secrets?: HotelSecretService,
    @Optional() @Inject(DJUBO_CLIENT) private readonly djuboClient?: DjuboClient,
    @Optional() private readonly direct?: DirectQuoteService,
  ) {}

  /** False until a real Djubo client is registered: credentials alone quote nothing. */
  get djuboAvailable(): boolean {
    return Boolean(this.djuboClient);
  }

  async providerFor(hotel: QuotedHotel, childAges?: number[] | null): Promise<ProviderHandle> {
    if (hotel.provider.type === 'direct' && this.direct) {
      return this.direct.provider(hotel, childAges);
    }
    if (hotel.provider.type !== 'djubo' || !this.secrets || !this.djuboClient) {
      return providerFor(hotel);
    }
    const credentials = await this.secrets.djubo(hotel.id);
    if (!credentials) return providerFor(hotel);
    return createDjuboProvider(credentials, this.djuboClient);
  }

  /**
   * A quote for a complete stay, or null. Never throws: a provider problem is
   * logged and the guest gets the enquiry path instead.
   */
  async quote(
    hotel: QuotedHotel,
    stay: StaySlots | null | undefined,
    roomName: string | null,
    /** Child ages from the booking form, for engines that price by age. */
    childAges?: number[] | null,
  ): Promise<StayQuote | null> {
    if (!stay) return null;
    const request = stayRequest(stay, roomName);
    if (!request) return null;

    try {
      const provider = await this.providerFor(hotel, childAges);
      if (!provider.connected) return null;
      if (provider.requestOptions) {
        // One provider call gives both the rooms on offer and the chosen one.
        const options = await provider.requestOptions(request);
        if (!options.length) return null;
        // "Dlx · With breakfast" picks that plan; "Dlx" alone its cheapest plan.
        const wanted = roomName?.trim().toLowerCase();
        const named = wanted
          ? (options.find((option) => optionLabel(option).toLowerCase() === wanted) ??
            options.find((option) => option.roomName?.trim().toLowerCase() === wanted))
          : undefined;
        return {
          quote: named ?? options[0],
          options,
          roomChosen: Boolean(named),
          showRate: hotel.provider.showPrices,
        };
      }
      const quote = await provider.requestQuote(request);
      if (!quote) return null;
      return {
        quote,
        options: [quote],
        roomChosen: Boolean(roomName),
        showRate: hotel.provider.showPrices,
      };
    } catch (error) {
      this.logger.warn(`Quote lookup failed for hotel ${hotel.id}: ${(error as Error).message}`);
      return null;
    }
  }
}
