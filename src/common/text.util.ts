/**
 * Small, dependency-free text helpers.
 *
 * Grouping unanswered questions needs the same question to hash identically
 * whether the guest typed "Is parking free?" or "is parking free". Pure so the
 * eval suite can assert the behaviour without a database.
 */

/** Lowercase, strip punctuation and collapse whitespace. */
export function normalizeQuestion(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
