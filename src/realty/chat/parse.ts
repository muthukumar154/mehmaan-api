import { AREA_UNITS, type AreaUnit } from '../units';
import type { LatLng } from '../maps-link';
import type { Deal, Kind } from '../listings/listing-types';

/**
 * What a real-estate customer's message says about what they want, read with
 * rules only: "2bhk rent Anna Nagar under 25k", "plot near Tidel, 1 cr",
 * "Velachery la 3bhk veedu vaadagaikku venum". Pure, so it is unit-tested
 * without a model. Money is in paise, areas in square feet.
 */

export type Timeline = 'now' | '3_months' | '6_months' | 'later';
export type YesNo = 'yes' | 'no';
export type Purpose = 'self' | 'investment';

export interface Requirement {
  deal?: Deal;
  kinds?: Kind[];
  bhk?: number[];
  budgetMin?: number;
  budgetMax?: number;
  areaSqft?: number;
  localities?: string[];
  /** The landmark or pin distance is measured from. */
  near?: string;
  timeline?: Timeline;
  loan?: YesNo;
  purpose?: Purpose;
}

export interface Landmark {
  name: string;
  aliases: string[];
  pin: LatLng;
}

export interface Parsed {
  requirement: Requirement;
  landmark: Landmark | null;
  radiusKm: number | null;
  /** "Call me", "call pannunga", "phone karo". */
  wantsCallback: boolean;
  /** "Talk to a person". */
  wantsPerson: boolean;
  /** An Indian mobile number, as +91XXXXXXXXXX. */
  phone: string | null;
  /** Letter-and-number words that may be listing codes ("NR-104", "fl 101"). */
  codes: string[];
  /** Plain yes or no ("haan", "illa"), for the question asked last. */
  yesNo: YesNo | null;
}

/** The qualifying questions, in the order they are asked. */
export const QUESTIONS = [
  'deal',
  'area',
  'budget',
  'kind',
  'timeline',
  'loan',
  'purpose',
  'phone',
] as const;
export type Question = (typeof QUESTIONS)[number];

const LAKH = 1_00_000;
const CRORE = 1_00_00_000;

/** Lower case, punctuation as spaces, one space between words. */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[₹]/g, ' rs ')
    .replace(/[^a-z0-9.,\-/ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Letters and digits only: "Anna Nagar" and "annanagar" are the same place. */
export const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

const PHONE = /(?:\+?91[\s-]?|0)?([6-9]\d{4})[\s-]?(\d{5})(?!\d)/;

export function phoneIn(text: string): string | null {
  const match = PHONE.exec(text);
  return match ? `+91${match[1]}${match[2]}` : null;
}

// ---- money --------------------------------------------------------------

const UNIT = String.raw`(lakhs?|lacs?|lakh|lac|l|crores?|crs?|cr|c|k|thousand|thousands)`;
const NUM = String.raw`(\d+(?:\.\d+)?)`;
const RANGE = new RegExp(
  String.raw`(?:between\s+)?${NUM}\s*${UNIT}?\s*(?:-|to|and|se|–)\s*${NUM}\s*${UNIT}\b`,
);
const AMOUNT = new RegExp(String.raw`${NUM}\s*${UNIT}\b`, 'g');
/** 25000, 25,000, rs 18000; never a phone number or a year on its own. */
const PLAIN =
  /(?:rs\.?\s*)?(\d{1,3}(?:,\d{2,3})+|\d{4,8})(?!\s*(?:sq|sft|cent|ground|acre|yard|gunta|km|bhk))/g;

function paise(value: number, unit: string | undefined): number | null {
  const u = (unit ?? '').toLowerCase();
  if (/^(lakhs?|lacs?|lakh|lac|l)$/.test(u)) return Math.round(value * LAKH * 100);
  if (/^(crores?|crs?|cr|c)$/.test(u)) return Math.round(value * CRORE * 100);
  if (/^(k|thousands?)$/.test(u)) return Math.round(value * 1_000 * 100);
  return null;
}

const MAX_WORDS =
  /\b(under|below|upto|up to|within|max|maximum|less than|not more than|budget|tak|ke andar|se kam|kulla|ullae|ulla|varaikum|varai)\b/;
const MIN_WORDS = /\b(above|over|min|minimum|at least|atleast|more than|se zyada|mela|mele)\b/;

/** The budget, in paise: one amount is the most they will pay. */
export function budgetIn(text: string): { min?: number; max?: number } {
  const said = normalise(text).replace(PHONE, ' ');
  const range = RANGE.exec(said);
  if (range) {
    const [, a, unitA, b, unitB] = range;
    const low = paise(Number(a), unitA ?? unitB);
    const high = paise(Number(b), unitB);
    if (low !== null && high !== null && low <= high) return { min: low, max: high };
  }
  const amounts: Array<{ value: number; at: number }> = [];
  for (const match of said.matchAll(AMOUNT)) {
    // "2 l" is not money when it is "2 bhk" or a code; units need a number.
    const value = paise(Number(match[1]), match[2]);
    if (value !== null && value >= 1_000 * 100) amounts.push({ value, at: match.index ?? 0 });
  }
  if (!amounts.length) {
    for (const match of said.matchAll(PLAIN)) {
      const rupees = Number(match[1].replace(/,/g, ''));
      const before = said.slice(Math.max(0, (match.index ?? 0) - 2), match.index ?? 0);
      // A year ("2027") or a pincode is not a budget.
      if (/^(19|20)\d{2}$/.test(match[1]) || /^\d{6}$/.test(match[1])) continue;
      // "NR-1040" is a code: letters stuck to the number.
      if (!match[0].startsWith('rs') && /[a-z]-?$/.test(before)) continue;
      if (rupees >= 1_000) amounts.push({ value: rupees * 100, at: match.index ?? 0 });
    }
  }
  if (!amounts.length) return {};
  const { value, at } = amounts[0];
  const lead = said.slice(Math.max(0, at - 24), at + 30);
  if (MIN_WORDS.test(lead) && !MAX_WORDS.test(said.slice(Math.max(0, at - 12), at)))
    return { min: value };
  return { max: value };
}

// ---- area and rooms -----------------------------------------------------

const AREA = new RegExp(
  String.raw`${NUM}\s*(sq\.?\s*ft|sqft|sft|square\s*feet|sq\.?\s*feet|sq\.?\s*yd|sqyd|sq\s*yards?|yards?|sq\.?\s*m|sqm|cents?|grounds?|acres?|guntas?)\b`,
);

function areaUnit(word: string): AreaUnit {
  const w = word.replace(/[\s.]/g, '');
  if (/^(sqft|sft|squarefeet|sqfeet)$/.test(w)) return 'sqft';
  if (/^(sqyd|sqyards?|yards?)$/.test(w)) return 'sqyd';
  if (/^(sqm)$/.test(w)) return 'sqm';
  if (/^cents?$/.test(w)) return 'cent';
  if (/^grounds?$/.test(w)) return 'ground';
  if (/^guntas?$/.test(w)) return 'gunta';
  return 'acre';
}

export function areaIn(text: string): number | null {
  const match = AREA.exec(normalise(text));
  if (!match) return null;
  return Math.round(Number(match[1]) * AREA_UNITS[areaUnit(match[2])]);
}

export function bhkIn(text: string): number[] {
  const said = normalise(text);
  const pair = /\b(\d)\s*(?:or|\/|-|to|,)\s*(\d)\s*(?:bhk|bed|beds|bedroom|bedrooms|bh)\b/.exec(
    said,
  );
  if (pair) {
    const [a, b] = [Number(pair[1]), Number(pair[2])].sort((x, y) => x - y);
    return Array.from({ length: Math.min(b - a, 4) + 1 }, (_, i) => a + i);
  }
  const one = /\b(\d)\s*(?:bhk|bed|beds|bedroom|bedrooms|bh|b\.h\.k)\b/.exec(said);
  return one && Number(one[1]) > 0 ? [Number(one[1])] : [];
}

// ---- words ----------------------------------------------------------------

const has = (said: string, words: RegExp) => words.test(said);

const RENT =
  /\b(rent|rental|renting|lease|leasing|to let|tolet|kiraya|kiraye|kiraaye|kiraya pe|vaadagai|vadagai|vaadagaikku|vadagaiku|vaadakai|vaadaga|pg|paying guest|hostel)\b/;
const SALE =
  /\b(buy|buying|purchase|purchasing|for sale|sale|own|kharid|khareed|kharidna|khareedna|lena hai|vaanga|vanga|vaanganum|vanganum|vangalam|resale)\b/;

const KIND_WORDS: Array<[Kind[], RegExp]> = [
  [['flat'], /\b(flat|flats|apartment|apartments|apt|apts|condo|gated community flat)\b/],
  [['villa'], /\b(villa|villas|row house|rowhouse)\b/],
  [
    ['house', 'villa'],
    /\b(house|houses|independent house|individual house|bungalow|veedu|ghar|makaan|makan|duplex)\b/,
  ],
  [['plot'], /\b(plot|plots|land|lands|site|sites|zameen|zamin|nilam|manai|layout plot)\b/],
  [
    ['commercial'],
    /\b(commercial|office|offices|shop|shops|showroom|warehouse|godown|kadai|dukaan|dukan|retail space|office space)\b/,
  ],
];

const CALLBACK =
  /\b(call me|call back|callback|call-back|ring me|phone me|give me a call|call pannunga|call pannuga|call pannu|call panni|call pannunga|call karo|call kijiye|call kar do|call karna|phone karo|phone kijiye|contact me|call me back|kal call|call pannalama)\b/;
const PERSON =
  /\b(talk to (a |an |the )?(person|human|agent|someone|team|owner|broker)|speak to (a |an |the )?(person|human|agent|someone|team)|real person|baat karni|baat karna|baat karao|pesanum|pesalama|pesa vendum)\b/;

const YES = /^(yes|yeah|yep|ya|yup|sure|ok|okay|haan|ha|han|ji|ji haan|aama|aamaa|amma|aam|s)\b/;
const NO = /^(no|nope|nah|nahi|nahin|na|illa|illai|venam|vendam|not needed|no need)\b/;

export function yesNoIn(text: string): YesNo | null {
  const said = normalise(text);
  if (NO.test(said)) return 'no';
  if (YES.test(said)) return 'yes';
  return null;
}

function timelineIn(said: string): Timeline | undefined {
  if (
    /\b(immediately|immediate|asap|urgent|urgently|right away|this month|this week|turant|jaldi|abhi|udane|seekiram|sikiram|ippove)\b/.test(
      said,
    )
  )
    return 'now';
  const months = /\b(\d{1,2})\s*(?:months?|mahine|mahina|maasam|masam)\b/.exec(said);
  if (months) {
    const n = Number(months[1]);
    return n <= 3 ? '3_months' : n <= 6 ? '6_months' : 'later';
  }
  if (
    /\b(next year|later|no hurry|just looking|just checking|not urgent|after a year)\b/.test(said)
  )
    return 'later';
  return undefined;
}

function loanIn(said: string): YesNo | undefined {
  if (
    /\b(no loan|without loan|full cash|cash payment|own funds|loan venam|loan vendam|loan nahi|loan not needed|no need of loan|no home loan)\b/.test(
      said,
    )
  )
    return 'no';
  if (/\b(home loan|loan|bank loan|emi|financing|finance)\b/.test(said)) return 'yes';
  return undefined;
}

function purposeIn(said: string): Purpose | undefined {
  if (/\b(invest|investment|investing|rental income|resale value|appreciation)\b/.test(said))
    return 'investment';
  if (
    /\b(self use|own use|self occupation|to live|for living|to stay|for family|own stay|for us|staying|end use)\b/.test(
      said,
    )
  )
    return 'self';
  return undefined;
}

/** Places this business sells in, from its listings: "Anna Nagar", "OMR". */
export function placesIn(text: string, places: string[]): string[] {
  const said = ` ${compact(text)} `;
  const words = new Set(normalise(text).split(' '));
  const found: string[] = [];
  for (const place of places) {
    const key = compact(place);
    if (!key) continue;
    // Short names ("OMR", "HSR") must be a whole word; longer ones may be typed joined.
    const hit = key.length <= 4 ? words.has(key) : said.includes(key);
    if (hit && !found.some((name) => compact(name) === key)) found.push(place);
  }
  return found;
}

function landmarkIn(text: string, landmarks: Landmark[]): Landmark | null {
  for (const landmark of landmarks) {
    if (placesIn(text, [landmark.name, ...landmark.aliases]).length) return landmark;
  }
  return null;
}

const CODE = /\b([a-z]{1,4})\s?-?\s?(\d{2,4})\b/gi;

export function parseMessage(
  text: string,
  context: { places?: string[]; landmarks?: Landmark[] } = {},
): Parsed {
  const said = normalise(text);
  const requirement: Requirement = {};

  if (has(said, RENT)) requirement.deal = 'rent';
  else if (has(said, SALE)) requirement.deal = 'sale';

  const kinds = new Set<Kind>();
  for (const [names, words] of KIND_WORDS) {
    if (words.test(said)) names.forEach((kind) => kinds.add(kind));
  }
  // "home loan" is not a house.
  if (kinds.size) requirement.kinds = [...kinds];

  const bhk = bhkIn(text);
  if (bhk.length) requirement.bhk = bhk;

  const budget = budgetIn(text);
  if (budget.min !== undefined) requirement.budgetMin = budget.min;
  if (budget.max !== undefined) requirement.budgetMax = budget.max;
  // Nobody pays twenty lakh a month in rent.
  if (!requirement.deal && (budget.max ?? budget.min ?? 0) >= 20 * LAKH * 100)
    requirement.deal = 'sale';

  const area = areaIn(text);
  if (area) requirement.areaSqft = area;

  const landmark = landmarkIn(text, context.landmarks ?? []);
  const places = placesIn(text, context.places ?? []).filter(
    (place) =>
      !landmark ||
      ![landmark.name, ...landmark.aliases].some((name) => compact(name) === compact(place)),
  );
  if (places.length) requirement.localities = places;
  if (landmark) requirement.near = landmark.name;

  const timeline = timelineIn(said);
  if (timeline) requirement.timeline = timeline;
  const loan = loanIn(said);
  if (loan) requirement.loan = loan;
  const purpose = purposeIn(said);
  if (purpose) requirement.purpose = purpose;

  const radius =
    /\b(?:within|in|under|around)?\s*(\d{1,2}(?:\.\d)?)\s*(?:km|kms|kilometers?|kilometres?)\b/.exec(
      said,
    );

  const codes = [...text.matchAll(CODE)]
    .filter(
      (match) => !/^(bhk|bh|rs|no|k|l|cr|sq|ft|km|pin|in|to|of|at|or|and|for|the)$/i.test(match[1]),
    )
    .map((match) => `${match[1]}${match[2]}`.toUpperCase());

  return {
    requirement,
    landmark,
    radiusKm: radius ? Number(radius[1]) : null,
    wantsCallback: has(said, CALLBACK),
    wantsPerson: has(said, PERSON),
    phone: phoneIn(text),
    codes,
    yesNo: yesNoIn(text),
  };
}

/** True when the message said anything about what they want. */
export function saysRequirement(parsed: Parsed): boolean {
  const r = parsed.requirement;
  return Boolean(
    r.deal ||
    r.kinds?.length ||
    r.bhk?.length ||
    r.budgetMax !== undefined ||
    r.budgetMin !== undefined ||
    r.areaSqft ||
    r.localities?.length ||
    r.near,
  );
}

/** Newer words win; lists are replaced, not merged, so "no, Velachery" moves on. */
export function mergeRequirement(before: Requirement, now: Requirement): Requirement {
  const merged: Requirement = { ...before };
  for (const [key, value] of Object.entries(now) as Array<[keyof Requirement, unknown]>) {
    if (value === undefined || (Array.isArray(value) && !value.length)) continue;
    (merged as Record<string, unknown>)[key] = value;
  }
  // Plots and commercial spaces have no bedrooms: "2 BHK" from before no longer applies.
  if (
    now.kinds?.length &&
    !now.bhk?.length &&
    now.kinds.every((kind) => kind === 'plot' || kind === 'commercial')
  )
    delete merged.bhk;
  // A new place replaces a landmark and the other way round.
  if (now.localities?.length && !now.near) delete merged.near;
  if (now.near && !now.localities?.length) delete merged.localities;
  // A new single budget replaces a whole range.
  if (now.budgetMax !== undefined && now.budgetMin === undefined) delete merged.budgetMin;
  if (now.budgetMin !== undefined && now.budgetMax === undefined) delete merged.budgetMax;
  // Changing between rent and buy makes the old budget meaningless.
  if (now.deal && before.deal && now.deal !== before.deal && now.budgetMax === undefined) {
    delete merged.budgetMax;
    delete merged.budgetMin;
  }
  return merged;
}

/** The next thing worth asking, or null when the requirement is complete. */
export function nextQuestion(
  requirement: Requirement,
  context: { hasPhone: boolean; hasOrigin: boolean },
): Question | null {
  for (const question of QUESTIONS) {
    switch (question) {
      case 'deal':
        if (!requirement.deal) return question;
        break;
      case 'area':
        if (!requirement.localities?.length && !requirement.near && !context.hasOrigin)
          return question;
        break;
      case 'budget':
        if (requirement.budgetMax === undefined && requirement.budgetMin === undefined)
          return question;
        break;
      case 'kind':
        if (!requirement.kinds?.length && !requirement.bhk?.length) return question;
        break;
      case 'timeline':
        if (!requirement.timeline) return question;
        break;
      case 'loan':
        if (requirement.deal === 'sale' && !requirement.loan) return question;
        break;
      case 'purpose':
        if (requirement.deal === 'sale' && !requirement.purpose) return question;
        break;
      case 'phone':
        if (!context.hasPhone) return question;
        break;
    }
  }
  return null;
}

/** A short answer to the question asked last: "yes" to "home loan?". */
export function answerTo(
  question: string | null | undefined,
  parsed: Parsed,
  text: string,
): Requirement {
  const said = normalise(text);
  if (question === 'loan' && parsed.yesNo) return { loan: parsed.yesNo };
  if (question === 'purpose') {
    if (/\b(self|own|myself|family|living|stay)\b/.test(said)) return { purpose: 'self' };
    if (/\b(invest|investment|rental)\b/.test(said)) return { purpose: 'investment' };
  }
  if (question === 'timeline' && /\b(soon|now|yes)\b/.test(said)) return { timeline: 'now' };
  if (question === 'deal') {
    if (/^(rent|renting)\b/.test(said)) return { deal: 'rent' };
    if (/^(buy|buying|sale|purchase)\b/.test(said)) return { deal: 'sale' };
  }
  return {};
}
