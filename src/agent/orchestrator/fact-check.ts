import type { StayQuote } from '../../booking/quote.service';

/**
 * Deterministic check that the final reply states no money amount the booking
 * system did not give us.
 *
 * Prices are the one fact a guest acts on and a model can garble (a merged
 * second answer, a "helpful" total, a rate from an old brochure). With a live
 * quote, the only amounts allowed are the nightly rate and rate × nights; when
 * the hotel does not share prices, no amount is allowed at all. Amounts the
 * knowledge base states are allowed only when the hotel shares prices and no
 * live quote is in play.
 */

export interface FactCheckInput {
  quote: StayQuote | null;
  /** The hotel setting: may the assistant state prices at all? */
  showPrices: boolean;
  nights: number | null;
}

export interface FactCheckResult {
  ok: boolean;
  /** Amounts found that are not allowed, as written in the reply. */
  violations: string[];
}

// "₹ 4,500", "Rs. 4500", "INR 4,500.00", "$120", "4500 rupees", "USD 120".
const AMOUNT =
  /(?:(₹|rs\.?|inr|\$|usd|€|eur|£|gbp|aed)\s?(\d[\d,]*(?:\.\d{1,2})?))|(?:(\d[\d,]*(?:\.\d{1,2})?)\s?(₹|rs\.?|inr|rupees?|usd|dollars?|€|eur|euros?|£|gbp|aed)\b)/giu;

export function findAmounts(
  text: string,
  extraCurrency?: string | null,
): Array<{ raw: string; value: number }> {
  const found: Array<{ raw: string; value: number }> = [];
  for (const match of text.matchAll(AMOUNT)) {
    const digits = match[2] ?? match[3];
    if (digits) found.push({ raw: match[0].trim(), value: toNumber(digits) });
  }
  const code = extraCurrency?.trim();
  if (code && /^[a-z]{3}$/i.test(code) && !/^(inr|usd|eur|gbp|aed)$/i.test(code)) {
    const custom = new RegExp(
      `\\b${code}\\s?(\\d[\\d,]*(?:\\.\\d{1,2})?)|(\\d[\\d,]*(?:\\.\\d{1,2})?)\\s?${code}\\b`,
      'gi',
    );
    for (const match of text.matchAll(custom)) {
      const digits = match[1] ?? match[2];
      if (digits) found.push({ raw: match[0].trim(), value: toNumber(digits) });
    }
  }
  return found;
}

export function checkFacts(reply: string, input: FactCheckInput): FactCheckResult {
  const amounts = findAmounts(reply, input.quote?.quote.currency);
  if (!amounts.length) return { ok: true, violations: [] };

  const live = input.quote;
  if (!input.showPrices || (live && !live.showRate)) {
    return { ok: false, violations: amounts.map((amount) => amount.raw) };
  }
  if (!live) return { ok: true, violations: [] };

  // Any room the provider offered, per night or for the whole stay.
  const rates = [live.quote, ...(live.options ?? [])].map((option) => option.nightlyRate);
  const allowed = rates.flatMap((rate) => [
    rate,
    ...(input.nights && input.nights > 1 ? [rate * input.nights] : []),
  ]);
  const violations = amounts
    .filter((amount) => !allowed.some((value) => Math.abs(value - amount.value) < 0.01))
    .map((amount) => amount.raw);
  return { ok: violations.length === 0, violations };
}

/**
 * Removes every sentence that contains one of the given amounts. Returns an
 * empty string when nothing is left.
 */
export function stripSentences(reply: string, amounts: string[]): string {
  const sentences = reply.match(/[^.!?।]+[.!?।]*\s*/gu) ?? [reply];
  return sentences
    .filter((sentence) => !amounts.some((amount) => sentence.includes(amount)))
    .join('')
    .trim();
}

function toNumber(digits: string): number {
  return Number(digits.replace(/,/g, ''));
}
