import { distanceKm, type LatLng } from '../maps-link';
import type { Kind, PublicListing } from '../listings/listing-types';
import { compact, type Requirement } from './parse';

/**
 * Listings that fit what the customer asked for. Rules are applied one at a
 * time, so when nothing fits the customer is told which wish was the one that
 * failed, with one true fact ("rents here start at ₹22,000"). Pure.
 */

export type SearchListing = PublicListing & { photos: Array<{ url: string }> };

export const MAX_RESULTS = 5;
export const DEFAULT_RADIUS_KM = 5;
/** A little over the budget is still shown, marked as over. */
export const BUDGET_SLACK = 0.1;

export interface Hit {
  listing: SearchListing;
  /** Kilometres from the landmark or pin, when one was given. */
  km: number | null;
  /** Over the budget, within the slack. */
  over: boolean;
}

export type Missing =
  | { rule: 'kind'; deal: Requirement['deal'] }
  | {
      rule: 'area';
      places: string[];
      elsewhere: string[];
      /** Measured from a landmark or pin: how far it looked, and the closest one beyond. */
      radiusKm?: number;
      closest?: { locality: string; km: number } | null;
    }
  | { rule: 'bhk'; bhk: number[]; available: number[] }
  | { rule: 'budget'; from: number; to: number; deal: Requirement['deal']; tooLow: boolean };

export interface SearchResult {
  hits: Hit[];
  /** How many fit in all, before the first five. */
  total: number;
  missing: Missing | null;
}

export interface Origin extends LatLng {
  label: string;
}

/** The asking price the customer's budget is compared with. */
export function priceOf(listing: Pick<PublicListing, 'deal' | 'price' | 'rent'>): number | null {
  return (listing.deal === 'rent' ? listing.rent : listing.price) ?? null;
}

const placesOf = (listing: SearchListing) => [listing.address.locality, ...listing.nearby];

function placeScore(listing: SearchListing, wanted: string[]): number {
  const keys = wanted.map(compact);
  if (keys.includes(compact(listing.address.locality))) return 2;
  return listing.nearby.some((place) => keys.includes(compact(place))) ? 1 : 0;
}

export function searchListings(
  listings: SearchListing[],
  want: Requirement,
  options: { origin?: Origin | null; radiusKm?: number | null } = {},
): SearchResult {
  const origin = options.origin ?? null;
  const radius = options.radiusKm ?? DEFAULT_RADIUS_KM;
  const nothing = (missing: Missing): SearchResult => ({ hits: [], total: 0, missing });

  // 1. What it is: available, rent or sale, the kind.
  let pool = listings.filter(
    (listing) =>
      listing.status === 'available' &&
      (!want.deal || listing.deal === want.deal) &&
      (!want.kinds?.length || want.kinds.includes(listing.kind as Kind)),
  );
  if (!pool.length) return nothing({ rule: 'kind', deal: want.deal });

  // 2. Where: the localities named, or within reach of the landmark or pin.
  const km = new Map<string, number>();
  if (origin) {
    for (const listing of pool) {
      if (listing.pin) km.set(listing.id, distanceKm(origin, listing.pin));
    }
  }
  const wanted = want.localities ?? [];
  if (wanted.length || origin) {
    const near = pool.filter(
      (listing) =>
        (wanted.length && placeScore(listing, wanted) > 0) ||
        (origin && (km.get(listing.id) ?? Infinity) <= radius),
    );
    if (!near.length) {
      const elsewhere = [...new Set(pool.map((listing) => listing.address.locality))].slice(0, 4);
      if (origin && !wanted.length) {
        const nearest = pool
          .filter((listing) => km.has(listing.id))
          .sort((a, b) => km.get(a.id)! - km.get(b.id)!)[0];
        return nothing({
          rule: 'area',
          places: [origin.label],
          elsewhere,
          radiusKm: radius,
          closest: nearest
            ? { locality: nearest.address.locality, km: Math.round(km.get(nearest.id)!) }
            : null,
        });
      }
      return nothing({ rule: 'area', places: wanted, elsewhere });
    }
    pool = near;
  }

  // 3. Rooms.
  if (want.bhk?.length) {
    const fits = pool.filter((listing) => listing.bhk !== null && want.bhk!.includes(listing.bhk));
    if (!fits.length) {
      const available = [
        ...new Set(pool.flatMap((listing) => (listing.bhk ? [listing.bhk] : []))),
      ].sort((a, b) => a - b);
      return nothing({ rule: 'bhk', bhk: want.bhk, available });
    }
    pool = fits;
  }

  // 4. Budget, with a little slack above the most they said.
  const max = want.budgetMax;
  const min = want.budgetMin;
  if (max !== undefined || min !== undefined) {
    const fits = pool.filter((listing) => {
      const price = priceOf(listing);
      if (price === null) return false;
      if (max !== undefined && price > max * (1 + BUDGET_SLACK)) return false;
      if (min !== undefined && price < min * (1 - BUDGET_SLACK)) return false;
      return true;
    });
    if (!fits.length) {
      const prices = pool.flatMap((listing) => {
        const price = priceOf(listing);
        return price === null ? [] : [price];
      });
      return nothing({
        rule: 'budget',
        from: Math.min(...prices),
        to: Math.max(...prices),
        deal: want.deal ?? (pool[0].deal as Requirement['deal']),
        // Only a lowest price was given ("above 2 crore"), and everything is cheaper.
        tooLow: max === undefined,
      });
    }
    pool = fits;
  }

  // Best first: within budget, the named place, the closest, the area asked, the cheapest.
  const hits = pool.map((listing) => {
    const price = priceOf(listing);
    return {
      listing,
      km: km.has(listing.id) ? Math.round(km.get(listing.id)! * 10) / 10 : null,
      over: max !== undefined && price !== null && price > max,
      place: wanted.length ? placeScore(listing, wanted) : 0,
      areaGap: want.areaSqft ? areaGap(listing, want.areaSqft) : 0,
      price: price ?? Infinity,
    };
  });
  hits.sort(
    (a, b) =>
      Number(a.over) - Number(b.over) ||
      b.place - a.place ||
      (a.km ?? Infinity) - (b.km ?? Infinity) ||
      a.areaGap - b.areaGap ||
      a.price - b.price,
  );
  return {
    hits: hits.slice(0, MAX_RESULTS).map(({ listing, km: distance, over }) => ({
      listing,
      km: distance,
      over,
    })),
    total: hits.length,
    missing: null,
  };
}

/** How far the listing's size is from the size asked, as a share of it. */
function areaGap(listing: SearchListing, sqft: number): number {
  const size = listing.areas?.plot ?? listing.areas?.builtUp ?? listing.areas?.carpet ?? null;
  return size === null ? 1 : Math.abs(size - sqft) / sqft;
}

/** Every place name customers may use for this business's listings. */
export function knownPlaces(listings: SearchListing[]): string[] {
  const seen = new Map<string, string>();
  for (const listing of listings) {
    for (const place of placesOf(listing)) {
      const key = compact(place);
      if (key && !seen.has(key)) seen.set(key, place);
    }
  }
  return [...seen.values()];
}
