import { z } from 'zod';
import type { Listing } from '../../generated/prisma-mongo';
import { AREA_UNITS, type AreaUnit, toSqft } from '../units';

export const DEALS = ['sale', 'rent'] as const;
export const KINDS = ['flat', 'house', 'villa', 'plot', 'commercial'] as const;
export const STATUSES = ['draft', 'available', 'on_hold', 'sold', 'rented'] as const;
export const FURNISHING = ['unfurnished', 'semi', 'full'] as const;
export type Deal = (typeof DEALS)[number];
export type Kind = (typeof KINDS)[number];
export type ListingStatus = (typeof STATUSES)[number];

/** Codes the AI can say aloud: FL-101, PL-102. */
export const CODE_PREFIX: Record<Kind, string> = {
  flat: 'FL',
  house: 'HS',
  villa: 'VL',
  plot: 'PL',
  commercial: 'CM',
};
export const FIRST_NUMBER = 101;

export const LISTING_LIMITS = { photos: 12, amenities: 30, nearby: 10, approvals: 6 } as const;

export function codeKeyOf(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function nextCode(prefix: string, codeKeys: string[]): string {
  const last = codeKeys
    .filter((key) => key.startsWith(prefix) && /^\d{1,6}$/.test(key.slice(prefix.length)))
    .reduce((top, key) => Math.max(top, Number(key.slice(prefix.length))), FIRST_NUMBER - 1);
  return `${prefix}-${last + 1}`;
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => value || null);
/** ₹1,000 to ₹1,000 crore, in paise. */
const paise = z.number().int().min(100_000).max(1_000_000_000_000);
const fileId = z.string().regex(/^[a-f0-9]{32}$/);
const list = (max: number, each = 60) =>
  z
    .array(z.string().trim().min(1).max(each))
    .max(max)
    .default([])
    .transform((values) => [...new Set(values)]);
const area = z
  .object({
    value: z.number().positive().max(100_000_000),
    unit: z.enum(Object.keys(AREA_UNITS) as [AreaUnit, ...AreaUnit[]]),
  })
  .nullish();

export const listingInputSchema = z
  .object({
    code: z.string().trim().max(16).nullish(),
    status: z.enum(STATUSES).default('available'),
    deal: z.enum(DEALS),
    kind: z.enum(KINDS),
    subtype: text(40),
    title: z.string().trim().min(4).max(100),
    description: text(2_000),
    price: paise.nullish(),
    rent: paise.nullish(),
    deposit: paise.nullish(),
    maintenance: paise.nullish(),
    areas: z.object({ builtUp: area, carpet: area, plot: area }).default({}),
    bhk: z.number().int().min(0).max(20).nullish(),
    bathrooms: z.number().int().min(0).max(20).nullish(),
    floor: z.number().int().min(-3).max(200).nullish(),
    totalFloors: z.number().int().min(1).max(200).nullish(),
    facing: text(20),
    furnishing: z.enum(FURNISHING).nullish(),
    parking: text(60),
    amenities: list(LISTING_LIMITS.amenities),
    approvals: list(LISTING_LIMITS.approvals, 80),
    possession: z
      .string()
      .trim()
      .regex(/^(ready|\d{4}-(0[1-9]|1[0-2]))$/, 'Use "ready" or a month like 2027-06.')
      .nullish(),
    availableFrom: z.coerce.date().nullish(),
    project: text(80),
    builder: text(80),
    address: z.object({
      line1: text(200),
      locality: z.string().trim().min(2).max(80),
      city: z.string().trim().min(2).max(60),
      pincode: z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'PIN code is 6 digits.')
        .nullish(),
    }),
    nearby: list(LISTING_LIMITS.nearby, 80),
    mapUrl: z.string().trim().max(2_000).nullish(),
    photoFileIds: z.array(fileId).max(LISTING_LIMITS.photos).default([]),
    owner: z.object({ name: text(80), phone: text(20), notes: text(500) }).nullish(),
  })
  .superRefine((value, context) => {
    if (value.deal === 'sale' && !value.price && value.status !== 'draft') {
      context.addIssue({
        code: 'custom',
        path: ['price'],
        message: 'A listing for sale needs a price.',
      });
    }
    if (value.deal === 'rent' && !value.rent && value.status !== 'draft') {
      context.addIssue({
        code: 'custom',
        path: ['rent'],
        message: 'A rental needs the monthly rent.',
      });
    }
    if (value.floor != null && value.totalFloors != null && value.floor > value.totalFloors) {
      context.addIssue({
        code: 'custom',
        path: ['floor'],
        message: 'The floor is above the top floor.',
      });
    }
  });
export type ListingInput = z.infer<typeof listingInputSchema>;

/** Areas as stored: square feet. */
export function areasOf(input: ListingInput['areas']) {
  const sqft = (value: { value: number; unit: AreaUnit } | null | undefined) =>
    value ? toSqft(value.value, value.unit) : null;
  return { builtUp: sqft(input.builtUp), carpet: sqft(input.carpet), plot: sqft(input.plot) };
}

/**
 * What customers and the AI may know about a listing. The owner's details
 * are left out here, so nothing downstream can leak them.
 */
export type PublicListing = Omit<
  Listing,
  | 'owner'
  | 'hotelId'
  | 'codeKey'
  | 'instagramMediaId'
  | 'externalId'
  | 'externalHash'
  | 'photoSources'
>;

export function publicListing(listing: Listing): PublicListing {
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    owner,
    hotelId,
    codeKey,
    instagramMediaId,
    externalId,
    externalHash,
    photoSources,
    ...rest
  } = listing;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return rest;
}

/** Only these are shown to customers. */
export function isListed(listing: Pick<Listing, 'status'>): boolean {
  return listing.status === 'available' || listing.status === 'on_hold';
}
