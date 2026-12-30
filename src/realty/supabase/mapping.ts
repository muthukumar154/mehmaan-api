import { createHash } from 'node:crypto';
import { z } from 'zod';
import { budgetIn } from '../chat/parse';
import { NOT_GIVEN } from '../instagram/caption-draft';
import {
  DEALS,
  FURNISHING,
  KINDS,
  listingInputSchema,
  STATUSES,
  type Deal,
  type Kind,
  type ListingInput,
} from '../listings/listing-types';
import { AREA_UNITS, type AreaUnit } from '../units';

/**
 * How a client's Supabase table becomes our listings: which column feeds
 * each field, and how its values read. Pure, so it is unit-tested; the sync
 * (listing-sync.service.ts) does the reading and writing.
 */

export const MONEY_FIELDS = ['price', 'rent', 'deposit', 'maintenance'] as const;
export const AREA_FIELDS = ['builtUp', 'carpet', 'plot'] as const;
export const CHOICE_FIELDS = ['deal', 'kind', 'status', 'furnishing'] as const;
export const LIST_FIELDS = ['amenities', 'photos'] as const;
export const NUMBER_FIELDS = ['bhk', 'bathrooms', 'floor', 'totalFloors', 'lat', 'lng'] as const;
export const TEXT_FIELDS = [
  'code',
  'title',
  'description',
  'facing',
  'parking',
  'project',
  'builder',
  'line1',
  'locality',
  'city',
  'pincode',
  'mapUrl',
] as const;

export const FIELDS = [
  ...TEXT_FIELDS,
  ...CHOICE_FIELDS,
  ...MONEY_FIELDS,
  ...AREA_FIELDS,
  ...NUMBER_FIELDS,
  ...LIST_FIELDS,
] as const;
export type Field = (typeof FIELDS)[number];

export const MONEY_UNITS = ['rupees', 'lakh', 'crore'] as const;
export type MoneyUnit = (typeof MONEY_UNITS)[number];

const CHOICES: Record<(typeof CHOICE_FIELDS)[number], readonly string[]> = {
  deal: DEALS,
  kind: KINDS,
  status: STATUSES,
  furnishing: FURNISHING,
};

const column = z.string().trim().min(1).max(63);
const fieldMap = z
  .object({
    column,
    /** Money: what a bare number means. Areas: the unit of the number. */
    unit: z.union([z.enum(MONEY_UNITS), z.enum(Object.keys(AREA_UNITS) as [AreaUnit])]).optional(),
    /** Choices: their value (lower case) → ours. */
    values: z.record(z.string().max(80), z.string().max(20)).optional(),
  })
  .strict();
export type FieldMap = z.infer<typeof fieldMap>;

export const mappingSchema = z
  .partialRecord(z.enum(FIELDS), fieldMap)
  .superRefine((mapping, context) => {
    for (const field of CHOICE_FIELDS) {
      for (const [theirs, ours] of Object.entries(mapping[field]?.values ?? {})) {
        if (!CHOICES[field].includes(ours)) {
          context.addIssue({
            code: 'custom',
            path: [field],
            message: `"${theirs}" can't become ${field} "${ours}".`,
          });
        }
      }
    }
  });
export type Mapping = Partial<Record<Field, FieldMap>>;

// ── Guessing ──────────────────────────────────────────────────────────

const SYNONYMS: Record<Field, string[]> = {
  code: ['code', 'listingcode', 'propertycode', 'refno', 'reference', 'ref', 'sku'],
  title: ['title', 'name', 'headline', 'propertyname', 'listingtitle'],
  description: ['description', 'details', 'desc', 'about', 'summary', 'notes'],
  deal: [
    'deal',
    'dealtype',
    'listingtype',
    'purpose',
    'transaction',
    'transactiontype',
    'for',
    'saleorrent',
    'category',
  ],
  kind: ['kind', 'propertytype', 'type', 'ptype', 'propertykind', 'subtype'],
  status: ['status', 'availability', 'state', 'listingstatus'],
  furnishing: ['furnishing', 'furnished', 'furnishingstatus', 'furnishtype'],
  price: [
    'price',
    'saleprice',
    'amount',
    'cost',
    'expectedprice',
    'askingprice',
    'totalprice',
    'value',
  ],
  rent: ['rent', 'monthlyrent', 'rentamount', 'rentpermonth', 'rental'],
  deposit: ['deposit', 'securitydeposit', 'advance'],
  maintenance: ['maintenance', 'maintenancecharges', 'maintenancecharge', 'cam'],
  builtUp: [
    'builtup',
    'builtuparea',
    'area',
    'size',
    'sqft',
    'areasqft',
    'superbuiltup',
    'superarea',
    'saleablearea',
  ],
  carpet: ['carpet', 'carpetarea'],
  plot: ['plot', 'plotarea', 'landarea', 'plotsize', 'sitearea'],
  bhk: ['bhk', 'bedrooms', 'beds', 'bedroom', 'rooms', 'noofbedrooms'],
  bathrooms: ['bathrooms', 'baths', 'bathroom', 'toilets'],
  floor: ['floor', 'floorno', 'floornumber'],
  totalFloors: ['totalfloors', 'floors', 'nooffloors'],
  facing: ['facing', 'direction'],
  parking: ['parking', 'carparking', 'parkings'],
  amenities: ['amenities', 'features', 'facilities', 'highlights'],
  project: ['project', 'projectname', 'society', 'building', 'apartmentname'],
  builder: ['builder', 'developer', 'buildername'],
  line1: ['address', 'addressline', 'addressline1', 'street', 'fulladdress', 'line1'],
  locality: [
    'locality',
    'area_name',
    'areaname',
    'neighbourhood',
    'neighborhood',
    'location',
    'suburb',
    'zone',
  ],
  city: ['city', 'town', 'district'],
  pincode: ['pincode', 'pin', 'zip', 'zipcode', 'postalcode', 'postcode'],
  mapUrl: ['mapurl', 'maplink', 'googlemap', 'googlemaps', 'maps', 'mapslink', 'locationlink'],
  lat: ['lat', 'latitude'],
  lng: ['lng', 'lon', 'long', 'longitude'],
  photos: [
    'photos',
    'images',
    'image',
    'photo',
    'imageurls',
    'photourls',
    'gallery',
    'pictures',
    'media',
    'thumbnail',
  ],
};

const squash = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Their value as one comparable word: "Semi-Furnished" → "semifurnished". */
export const valueKey = (value: unknown) =>
  squash(
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : '',
  );

/** Our choice for one of their values, by meaning; null when unclear. */
export function guessChoice(field: (typeof CHOICE_FIELDS)[number], value: unknown): string | null {
  const v = valueKey(value);
  if (!v) return null;
  if (field === 'deal') {
    if (/rent|lease|letting|tolet|pg|paying/.test(v)) return 'rent';
    if (/sale|sell|buy|resale|outright/.test(v)) return 'sale';
    return null;
  }
  if (field === 'kind') {
    if (/villa|bungalow|rowhouse/.test(v)) return 'villa';
    if (/plot|land|site|acre/.test(v)) return 'plot';
    if (/office|shop|commercial|warehouse|godown|retail|showroom|industrial/.test(v))
      return 'commercial';
    if (/independent|house|duplex|home/.test(v)) return 'house';
    if (/flat|apartment|apt|condo|studio|penthouse|bhk|pg/.test(v)) return 'flat';
    return null;
  }
  if (field === 'status') {
    if (/draft|pending|inactive|hidden|unpublished/.test(v)) return 'draft';
    if (/hold|reserved|booked|negotiation/.test(v)) return 'on_hold';
    if (/rented|leased|let/.test(v)) return 'rented';
    if (/sold|closed/.test(v)) return 'sold';
    if (/available|active|live|published|open|true|yes/.test(v)) return 'available';
    return null;
  }
  if (/semi/.test(v)) return 'semi';
  if (/unfurnished|bare|none|no/.test(v)) return 'unfurnished';
  if (/full|furnished/.test(v)) return 'full';
  return null;
}

/** A column's sample values, as numbers where they are numbers. */
function numbers(rows: Row[], name: string): number[] {
  return rows.map((row) => toNumber(row[name])).filter((value): value is number => value !== null);
}

export type Row = Record<string, unknown>;

/**
 * A first match of their columns to our fields, from column names, plus
 * value maps from the values seen. The owner checks it before any import.
 */
export function guessMapping(
  columns: string[],
  rows: Row[],
): { mapping: Mapping; idColumn: string | null } {
  const mapping: Mapping = {};
  const used = new Set<string>();
  for (const field of FIELDS) {
    const wanted = SYNONYMS[field];
    const found =
      columns.find((name) => !used.has(name) && squash(name) === squash(field)) ??
      columns.find((name) => !used.has(name) && wanted.includes(squash(name))) ??
      columns.find(
        (name) =>
          !used.has(name) && wanted.some((word) => word.length >= 5 && squash(name).includes(word)),
      );
    if (!found) continue;
    used.add(found);
    const map: FieldMap = { column: found };
    if ((CHOICE_FIELDS as readonly string[]).includes(field)) {
      const values: Record<string, string> = {};
      for (const row of rows) {
        const key = valueKey(row[found]);
        const ours = guessChoice(field as (typeof CHOICE_FIELDS)[number], row[found]);
        if (key && ours) values[key] = ours;
      }
      map.values = values;
    }
    if ((MONEY_FIELDS as readonly string[]).includes(field)) {
      // Rentals often share the price column; only sale rows say what a price means.
      const deal = mapping.deal;
      const sales = deal
        ? rows.filter((row) => (deal.values?.[valueKey(row[deal.column])] ?? 'sale') === 'sale')
        : rows;
      const seen = numbers(sales, found);
      // Prices written as "45" or "1.2" are in lakh; rents never are.
      const small = seen.length > 0 && seen.every((value) => value > 0 && value < 1_000);
      map.unit = field === 'price' && small ? 'lakh' : 'rupees';
    }
    if ((AREA_FIELDS as readonly string[]).includes(field)) {
      const name = squash(found);
      map.unit = /acre/.test(name)
        ? 'acre'
        : /cent/.test(name)
          ? 'cent'
          : /sqyd|yard/.test(name)
            ? 'sqyd'
            : 'sqft';
    }
    mapping[field] = map;
  }
  const idColumn =
    columns.find((name) => ['id', 'uuid', 'propertyid', 'listingid'].includes(squash(name))) ??
    columns.find((name) => squash(name).endsWith('id')) ??
    null;
  return { mapping, idColumn };
}

// ── Reading one row ───────────────────────────────────────────────────

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[,₹\s]/g, '').replace(/^rs\.?/i, '');
  if (!/^-?\d+(\.\d+)?$/.test(clean)) return null;
  return Number(clean);
}

const MONEY_TIMES: Record<MoneyUnit, number> = { rupees: 1, lakh: 1_00_000, crore: 1_00_00_000 };

/** Paise from "4500000", 45 (in lakh), "45 lakh", "₹1.2 Cr", "25k". */
export function moneyOf(value: unknown, unit: MoneyUnit = 'rupees'): number | null {
  const plain = toNumber(value);
  if (plain !== null) return plain > 0 ? Math.round(plain * MONEY_TIMES[unit] * 100) : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const read = budgetIn(value);
  return read.max ?? read.min ?? null;
}

/** A list from a Postgres array, JSON text, or "a, b; c". */
export function listOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) =>
        typeof item === 'string'
          ? [item]
          : item && typeof item === 'object' && 'url' in item
            ? [String((item as { url: unknown }).url)]
            : [],
      )
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (text.startsWith('[')) {
    try {
      return listOf(JSON.parse(text) as unknown);
    } catch {
      // Not JSON: read it as text below.
    }
  }
  const body = text.startsWith('{') && text.endsWith('}') ? text.slice(1, -1) : text;
  return body
    .split(/[,;\n|]/)
    .map((item) => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

const textOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = (
    typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
  ).trim();
  return text || null;
};

function choiceOf(
  field: (typeof CHOICE_FIELDS)[number],
  value: unknown,
  map?: FieldMap,
): string | null {
  const key = valueKey(value);
  if (!key) return null;
  return map?.values?.[key] ?? guessChoice(field, value);
}

const KIND_NAME: Record<Kind, string> = {
  flat: 'flat',
  house: 'independent house',
  villa: 'villa',
  plot: 'Plot',
  commercial: 'Commercial space',
};

export interface RowResult {
  /** Null when the row can't be a listing at all; `problems` says why. */
  input: ListingInput | null;
  /** https photo links, in order, at most 12. */
  photoUrls: string[];
  problems: string[];
  /** The fields this mapping fills (only these are changed on a later sync). */
  fields: Field[];
}

/**
 * One of their rows as our listing form would send it. A row missing what
 * customers need (area, city, a price) becomes a draft, never offered.
 */
export function rowToInput(row: Row, mapping: Mapping): RowResult {
  const problems: string[] = [];
  const get = (field: Field) => {
    const map = mapping[field];
    return map ? row[map.column] : undefined;
  };
  const text = (field: Field, max: number) => {
    const value = textOf(get(field));
    return value ? value.slice(0, max) : null;
  };
  const int = (field: Field) => {
    const value = toNumber(get(field));
    return value === null ? null : Math.round(value);
  };

  const price = moneyOf(get('price'), mapping.price?.unit as MoneyUnit | undefined);
  const said = choiceOf('deal', get('deal'), mapping.deal) as Deal | null;
  let rent = moneyOf(get('rent'), mapping.rent?.unit as MoneyUnit | undefined);
  const deal: Deal = said ?? (rent && !price ? 'rent' : 'sale');
  // No rent column: a rental's amount is in the price column, in rupees a month.
  if (deal === 'rent' && !mapping.rent && mapping.price) {
    const amount = toNumber(get('price'));
    if (amount !== null && amount > 0 && amount < 1_000) {
      rent = Math.round(amount * 1_000 * 100);
      problems.push(`Rent ${amount} read as ₹${(amount * 1_000).toLocaleString('en-IN')} a month.`);
    } else {
      rent = moneyOf(get('price'));
    }
  }
  const kind = (choiceOf('kind', get('kind'), mapping.kind) as Kind | null) ?? 'flat';
  if (get('deal') !== undefined && !said)
    problems.push(`Deal "${textOf(get('deal'))}" not understood; read as ${deal}.`);

  const area = (field: (typeof AREA_FIELDS)[number]) => {
    const value = toNumber(get(field));
    if (value === null || value <= 0) return null;
    return { value, unit: (mapping[field]?.unit as AreaUnit | undefined) ?? 'sqft' };
  };

  const bhk = kind === 'plot' ? null : int('bhk');
  const locality = text('locality', 80);
  const city = text('city', 60);
  const pincode = text('pincode', 6);
  const lat = toNumber(get('lat'));
  const lng = toNumber(get('lng'));
  const mapUrl =
    text('mapUrl', 2_000) ??
    (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
      ? `https://www.google.com/maps?q=${lat},${lng}`
      : null);

  const madeTitle = [
    bhk ? `${bhk}BHK` : null,
    bhk ? KIND_NAME[kind].toLowerCase() : KIND_NAME[kind].replace(/^./, (c) => c.toUpperCase()),
    deal === 'rent' ? 'for rent' : 'for sale',
    locality ? `in ${locality}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const title = text('title', 100);

  const mappedStatus = choiceOf('status', get('status'), mapping.status);
  let status = mappedStatus ?? 'available';
  const missing: string[] = [];
  if (!locality) missing.push('area');
  if (!city) missing.push('city');
  if (deal === 'sale' && !price) missing.push('price');
  if (deal === 'rent' && !rent) missing.push('rent');
  if (missing.length && (status === 'available' || status === 'on_hold')) {
    status = 'draft';
    problems.push(`No ${missing.join(', ')}: kept as a draft.`);
  }

  const photoUrls = listOf(get('photos'))
    .filter((url) => /^https:\/\//i.test(url))
    .slice(0, 12);

  const draft = {
    code: text('code', 16),
    status,
    deal,
    kind,
    subtype: null,
    title: title && title.length >= 4 ? title : madeTitle,
    description: text('description', 2_000),
    price: deal === 'sale' ? inRange(price) : null,
    rent: deal === 'rent' ? inRange(rent) : null,
    deposit: inRange(moneyOf(get('deposit'), mapping.deposit?.unit as MoneyUnit | undefined)),
    maintenance: inRange(
      moneyOf(get('maintenance'), mapping.maintenance?.unit as MoneyUnit | undefined),
    ),
    areas: { builtUp: area('builtUp'), carpet: area('carpet'), plot: area('plot') },
    bhk: bhk !== null && bhk >= 0 && bhk <= 20 ? bhk : null,
    bathrooms: clampInt(int('bathrooms'), 0, 20),
    floor: clampInt(int('floor'), -3, 200),
    totalFloors: clampInt(int('totalFloors'), 1, 200),
    facing: text('facing', 20),
    furnishing: choiceOf('furnishing', get('furnishing'), mapping.furnishing),
    parking: text('parking', 60),
    amenities: listOf(get('amenities'))
      .map((item) => item.slice(0, 60))
      .slice(0, 30),
    project: text('project', 80),
    builder: text('builder', 80),
    address: {
      line1: text('line1', 200),
      locality: locality && locality.length >= 2 ? locality : NOT_GIVEN,
      city: city && city.length >= 2 ? city : NOT_GIVEN,
      pincode: pincode && /^\d{6}$/.test(pincode) ? pincode : null,
    },
    mapUrl,
    photoFileIds: [],
  };
  if (draft.floor !== null && draft.totalFloors !== null && draft.floor > draft.totalFloors) {
    draft.totalFloors = null;
  }
  const parsed = listingInputSchema.safeParse(draft);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      input: null,
      photoUrls,
      problems: [...problems, `${first.path.join('.') || 'row'}: ${first.message}`],
      fields: mappedFields(mapping),
    };
  }
  return { input: parsed.data, photoUrls, problems, fields: mappedFields(mapping) };
}

function inRange(paise: number | null): number | null {
  return paise !== null && paise >= 100_000 && paise <= 1_000_000_000_000 ? paise : null;
}

function clampInt(value: number | null, min: number, max: number): number | null {
  return value !== null && value >= min && value <= max ? value : null;
}

export function mappedFields(mapping: Mapping): Field[] {
  return FIELDS.filter((field) => mapping[field]);
}

/** Changes when anything we'd write changes, so an unchanged row is skipped. */
export function rowHash(result: RowResult): string {
  return createHash('sha256')
    .update(JSON.stringify([result.input, result.photoUrls]))
    .digest('hex')
    .slice(0, 32);
}
