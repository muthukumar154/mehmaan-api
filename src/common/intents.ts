/**
 * Shared vocabulary for the reply contract. Kept outside the agent so the
 * deterministic development model and the eval assertions can use the same
 * intent names without importing prompt or service code.
 */

export const REPLY_INTENTS = [
  'rooms',
  'rates',
  'dining',
  'amenities',
  'policy',
  'location',
  'booking',
  'smalltalk',
  'complaint',
  'other',
] as const;

export type ReplyIntent = (typeof REPLY_INTENTS)[number];

const INTENT_PATTERNS: Array<[ReplyIntent, RegExp]> = [
  ['complaint', /\b(complaint|complain|refund|angry|unacceptable|worst|manager|sue|legal)\b/i],
  ['booking', /\b(book|booking|reserve|reservation|availability|available|dates?)\b/i],
  ['rates', /\b(price|prices|rate|rates|cost|charge|charges|tariff|how much|kitna)\b/i],
  ['dining', /\b(breakfast|dinner|lunch|restaurant|menu|food|bar|eat|dining)\b/i],
  ['amenities', /\b(pool|gym|wifi|wi-fi|spa|parking|laundry|amenity|amenities)\b/i],
  [
    'policy',
    /\b(cancel|cancellation|check-?in|check-?out|pet|pets|dog|cat|animal|smoke|smoking|\bid\b|policy|visa)\b/i,
  ],
  [
    'location',
    /\b(airport|taxi|cab|station|distance|near|direction|directions|transfer|pickup)\b/i,
  ],
  ['rooms', /\b(room|rooms|suite|bed|occupancy|family|balcony)\b/i],
];

/** Cheap keyword intent for the dev model and for eval expectations. */
export function inferIntent(text: string): ReplyIntent {
  for (const [intent, pattern] of INTENT_PATTERNS) {
    if (pattern.test(text)) return intent;
  }
  return isGreeting(text) ? 'smalltalk' : 'other';
}

export function isGreeting(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 40) return false;
  return /^(hi+|hello+|hey+|namaste|namaskar|good\s+(morning|afternoon|evening))\b[\s!.,]*$/i.test(
    trimmed,
  );
}
