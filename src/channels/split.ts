/**
 * Splits a reply into parts no longer than `max` characters, preferring
 * paragraph, then sentence, then word boundaries. A single word longer than
 * `max` (a long URL) is hard-cut as a last resort.
 *
 * Deterministic: a retried send re-splits the same text into the same parts,
 * which is what lets it resume at the first part not yet delivered.
 */
export function splitMessage(text: string, max: number): string[] {
  const body = text.trim();
  if (body.length <= max) return body ? [body] : [];

  const parts: string[] = [];
  let rest = body;

  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const cut =
      lastBreak(window, /\n\s*\n/g, max) ??
      lastBreak(window, /[.!?।]["')\]]?\s/g, max) ??
      lastBreak(window, /\s/g, max) ??
      max;

    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

/** End index of the last match that keeps the part within `max`, ignoring tiny parts. */
function lastBreak(window: string, pattern: RegExp, max: number): number | null {
  let best: number | null = null;
  for (const match of window.matchAll(pattern)) {
    const end = (match.index ?? 0) + match[0].length;
    // A part under a third of the limit wastes a message; look for a later break.
    if (end <= max && end >= max / 3) best = end;
  }
  return best;
}
