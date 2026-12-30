import { z } from 'zod';

/** A business's address in links: 3–50 lowercase letters, digits or dashes. */
export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/, 'Use 3–50 lowercase letters, digits or dashes.');

/** Old addresses kept per business, so links already shared keep working. */
export const MAX_PREVIOUS_SLUGS = 10;

/** The old-address list after moving from `from` to `to`: newest last, no repeats. */
export function previousSlugsAfter(current: readonly string[], from: string, to: string): string[] {
  const kept = current.filter((slug) => slug !== from && slug !== to);
  return [...kept, from].slice(-MAX_PREVIOUS_SLUGS);
}
