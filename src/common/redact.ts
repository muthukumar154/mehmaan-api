/**
 * Removes what identifies a guest from text that leaves the app or is kept for
 * quality work: QA cases on disk and traces sent to Langfuse. Pure.
 *
 * Pattern-based: a name typed in free text that is not one of `names` stays.
 */

/** Matched first and kept, so two dates in a row never read as a long number. */
const ISO_DATE = String.raw`(?<!\d)(?:19|20)\d\d-\d\d-\d\d(?!\d)`;
const CARD = new RegExp(String.raw`${ISO_DATE}|\b(?:\d[ -]?){12,18}\d\b`, 'g');
const PHONE = new RegExp(String.raw`${ISO_DATE}|(?<![\w/])\+?\d[\d -]{8,14}\d(?![\w/])`, 'g');
const IS_ISO_DATE = /^(?:19|20)\d\d-\d\d-\d\d$/;

/**
 * Emails, card-like numbers, phone numbers and the contact's own name. Dates,
 * times, prices and room numbers stay.
 */
export function redact(text: string, names: Array<string | null | undefined> = []): string {
  let out = text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<EMAIL>')
    .replace(CARD, (match) => (IS_ISO_DATE.test(match) ? match : '<CARD>'))
    .replace(PHONE, (match) =>
      !IS_ISO_DATE.test(match) && match.replace(/\D/g, '').length >= 10 ? '<PHONE>' : match,
    );
  const tokens = names
    .flatMap((name) => (name ?? '').split(/[\s@._]+/))
    .map((token) => token.trim())
    .filter((token) => token.length >= 3);
  for (const token of new Set(tokens)) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(token)}\\b`, 'giu'), '<NAME>');
  }
  return out;
}

/**
 * `redact` plus secrets that can appear in prompts or provider errors: booking
 * form links (whoever holds one can open the guest's form) and API keys.
 */
export function redactForTrace(text: string, names: Array<string | null | undefined> = []): string {
  return redact(
    text
      .replace(/\/book\/[\w.~%-]+/g, '/book/<TOKEN>')
      .replace(/\b(?:sk|pk)-[\w*-]{8,}/g, '<KEY>')
      .replace(/\bAIza[\w-]{20,}/g, '<KEY>')
      .replace(/\bBearer\s+[\w.~+/=-]{8,}/gi, 'Bearer <KEY>'),
    names,
  );
}

/** Applies `redactForTrace` to every string inside a JSON-like value. */
export function redactValue(
  value: unknown,
  names: Array<string | null | undefined> = [],
  depth = 0,
): unknown {
  if (typeof value === 'string') return redactForTrace(value, names);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= 12) return '<TOO DEEP>';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, names, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactValue(item, names, depth + 1)]),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
