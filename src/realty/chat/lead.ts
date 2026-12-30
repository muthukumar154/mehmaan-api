import type { LeadRequirement } from '../../generated/prisma-mongo';
import type { Deal, Kind } from '../listings/listing-types';
import { rupeesText } from '../units';
import type { Purpose, Requirement, Timeline, YesNo } from './parse';

/**
 * A real-estate lead: what is stored on it, what the team reads in the email
 * and on the Leads page, and when it counts as qualified. Pure.
 */

export function toLeadRequirement(want: Requirement): LeadRequirement {
  return {
    deal: want.deal ?? null,
    kinds: want.kinds ?? [],
    bhk: want.bhk ?? [],
    budgetMin: want.budgetMin ?? null,
    budgetMax: want.budgetMax ?? null,
    areaSqft: want.areaSqft ?? null,
    localities: want.localities ?? [],
    near: want.near ?? null,
    timeline: want.timeline ?? null,
    loan: want.loan ?? null,
    purpose: want.purpose ?? null,
  };
}

export function fromLeadRequirement(stored: LeadRequirement | null | undefined): Requirement {
  if (!stored) return {};
  const want: Requirement = {};
  if (stored.deal) want.deal = stored.deal as Deal;
  if (stored.kinds.length) want.kinds = stored.kinds as Kind[];
  if (stored.bhk.length) want.bhk = stored.bhk;
  if (stored.budgetMin !== null && stored.budgetMin !== undefined)
    want.budgetMin = stored.budgetMin;
  if (stored.budgetMax !== null && stored.budgetMax !== undefined)
    want.budgetMax = stored.budgetMax;
  if (stored.areaSqft) want.areaSqft = stored.areaSqft;
  if (stored.localities.length) want.localities = stored.localities;
  if (stored.near) want.near = stored.near;
  if (stored.timeline) want.timeline = stored.timeline as Timeline;
  if (stored.loan) want.loan = stored.loan as YesNo;
  if (stored.purpose) want.purpose = stored.purpose as Purpose;
  return want;
}

const TIMELINE: Record<Timeline, string> = {
  now: 'Right away',
  '3_months': 'Within 3 months',
  '6_months': 'Within 6 months',
  later: 'Later / just looking',
};

/** One fact per line, for the email: "Rent", "2/3 BHK flat", "Budget: under ₹25,000". */
export function requirementLines(want: Requirement): string[] {
  const budget =
    want.budgetMin !== undefined && want.budgetMax !== undefined
      ? `${rupeesText(want.budgetMin)} – ${rupeesText(want.budgetMax)}`
      : want.budgetMax !== undefined
        ? `up to ${rupeesText(want.budgetMax)}`
        : want.budgetMin !== undefined
          ? `from ${rupeesText(want.budgetMin)}`
          : null;
  const what = [want.bhk?.length ? `${want.bhk.join('/')} BHK` : null, want.kinds?.join(' or ')]
    .filter(Boolean)
    .join(' ');
  return [
    want.deal ? (want.deal === 'rent' ? 'To rent' : 'To buy') : null,
    what || null,
    want.localities?.length ? `Area: ${want.localities.join(', ')}` : null,
    want.near ? `Near: ${want.near}` : null,
    budget ? `Budget: ${budget}${want.deal === 'rent' ? ' a month' : ''}` : null,
    want.areaSqft ? `Size: about ${Math.round(want.areaSqft).toLocaleString('en-IN')} sq ft` : null,
    want.timeline ? `Timeline: ${TIMELINE[want.timeline]}` : null,
    want.loan ? `Home loan: ${want.loan === 'yes' ? 'needed' : 'not needed'}` : null,
    want.purpose ? `Purpose: ${want.purpose === 'self' ? 'own use' : 'investment'}` : null,
  ].filter((line): line is string => Boolean(line));
}

/** Something the team can act on: what they want, or a listing they asked about. */
export function hasInterest(want: Requirement, codes: string[]): boolean {
  return Boolean(
    codes.length ||
    want.deal ||
    want.kinds?.length ||
    want.bhk?.length ||
    want.localities?.length ||
    want.near ||
    want.budgetMax !== undefined ||
    want.budgetMin !== undefined,
  );
}

/** "919876543210" or "+919876543210" → "+91 98765 43210"; others unchanged. */
export function displayPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91'))
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  if (digits.length === 10) return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  return phone.startsWith('+') ? phone : `+${digits}`;
}

export const CHANNEL_NAME: Record<string, string> = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  web: 'Web chat',
};
