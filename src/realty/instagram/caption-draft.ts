import { parseMessage } from '../chat/parse';
import {
  CODE_PREFIX,
  listingInputSchema,
  type Kind,
  type ListingInput,
} from '../listings/listing-types';

/** Shown in the form until the owner fills it in; the draft is never offered to customers. */
export const NOT_GIVEN = 'Not given';

const KIND_NAME: Record<Kind, string> = {
  flat: 'Flat',
  house: 'Independent house',
  villa: 'Villa',
  plot: 'Plot',
  commercial: 'Commercial space',
};

const CODE_IN_CAPTION = new RegExp(
  `\\b(${Object.values(CODE_PREFIX).join('|')})\\s?-\\s?(\\d{2,4})\\b`,
  'i',
);

/** The caption without hashtags, mentions and blank runs. */
export function cleanCaption(caption: string): string {
  return caption
    .replace(/(^|\s)[#@][\p{L}\p{N}_.]+/gu, '$1')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Letters and digits only: the first line minus emoji and decoration. */
function plainLine(line: string): string {
  return line
    .replace(/[^\p{L}\p{N}\s,.&/()'-₹]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A draft listing read from an Instagram post's caption, with rules only
 * (the chat's own reader): "🏡 2BHK for rent in Anna Nagar · ₹25k/month ·
 * 950 sqft". What the caption doesn't say stays empty for the owner to fill
 * in; the area and city show "Not given". Pure; exported for tests.
 */
export function draftFromCaption(
  caption: string | null,
  context: { places: string[]; city: string | null; photoFileIds: string[] },
): ListingInput {
  const text = cleanCaption(caption ?? '');
  const parsed = parseMessage(text, { places: context.places });
  const want = parsed.requirement;
  const deal = want.deal ?? 'sale';
  const kind = want.kinds?.[0] ?? 'flat';
  const bhk = kind === 'plot' ? null : (want.bhk?.[0] ?? null);
  const said = want.budgetMax ?? want.budgetMin ?? null;
  // What the form takes: ₹1,000 to ₹1,000 crore.
  const money = said !== null && said >= 100_000 && said <= 1_000_000_000_000 ? said : null;
  const locality = want.localities?.[0] ?? null;
  const code = CODE_IN_CAPTION.exec(text);

  const firstLine = plainLine(text.split('\n').find((line) => plainLine(line).length >= 4) ?? '');
  const made = [
    bhk ? `${bhk}BHK` : null,
    bhk ? KIND_NAME[kind].toLowerCase() : KIND_NAME[kind],
    deal === 'rent' ? 'for rent' : 'for sale',
    locality ? `in ${locality}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const title = firstLine.length >= 4 && firstLine.length <= 100 ? firstLine : made;

  return listingInputSchema.parse({
    code: code ? `${code[1].toUpperCase()}-${code[2]}` : null,
    status: 'draft',
    deal,
    kind,
    title,
    description: text.slice(0, 2_000) || null,
    price: deal === 'sale' ? money : null,
    rent: deal === 'rent' ? money : null,
    areas: want.areaSqft
      ? kind === 'plot'
        ? { plot: { value: want.areaSqft, unit: 'sqft' } }
        : { builtUp: { value: want.areaSqft, unit: 'sqft' } }
      : {},
    bhk,
    address: { locality: locality ?? NOT_GIVEN, city: context.city?.trim() || NOT_GIVEN },
    photoFileIds: context.photoFileIds,
  });
}
