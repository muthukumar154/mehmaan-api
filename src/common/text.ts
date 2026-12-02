/**
 * Text helpers shared by embedding, retrieval and lexical scoring.
 *
 * Deliberately small: English + Hinglish hotel vocabulary, plural folding and
 * character n-grams. Postgres does the heavy linguistic lifting for full-text
 * search; this exists so the deterministic dev embedder and the lexical
 * coverage signal behave sensibly without a model.
 */

export const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'he',
  'her',
  'here',
  'him',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'me',
  'my',
  'no',
  'not',
  'of',
  'on',
  'or',
  'our',
  'she',
  'should',
  'so',
  'some',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'to',
  'too',
  'up',
  'us',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
  // Hindi/Hinglish function words common in guest messages.
  'kya',
  'hai',
  'hain',
  'ka',
  'ki',
  'ke',
  'ko',
  'me',
  'mein',
  'se',
  'aur',
  'ya',
  'bhi',
  'kab',
  'kahan',
  'kitna',
]);

/** Folds simple plurals so "dogs"/"dog" and "rates"/"rate" meet. */
export function stem(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('sses')) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us'))
    return token.slice(0, -1);
  return token;
}

export function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token))
    .map(stem);
}

/** Removes chunker heading-path lines ("Dining > Breakfast") from chunk text. */
export function stripHeadingPath(content: string): string {
  return content
    .split('\n')
    .filter((line) => !line.includes(' > '))
    .join('\n');
}

/**
 * Share of meaningful query terms present in the chunk, allowing one typo.
 *
 * RRF fuses positions, so a chunk that is the single best lexical match can be
 * outranked by chunks that are mediocre in all three lists. Coverage restores
 * the obvious signal: the answer that actually contains the words asked.
 * Guests type "resturant", "airprt" and "checkin", so a one-edit match counts.
 */
export function lexicalCoverage(queryTokens: string[], contentTokens: Iterable<string>): number {
  if (!queryTokens.length) return 0;

  const content = [...contentTokens];
  const exact = new Set(content);
  let hits = 0;

  for (const token of queryTokens) {
    if (exact.has(token)) {
      hits += 1;
      continue;
    }
    if (token.length < 4) continue;
    if (content.some((candidate) => candidate.length >= 4 && withinOneEdit(token, candidate))) {
      hits += 1;
    }
  }

  return hits / queryTokens.length;
}

/** True when the strings are equal or one insertion/deletion/substitution apart. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;

  let left = 0;
  let right = 0;
  let edits = 0;

  while (left < a.length && right < b.length) {
    if (a[left] === b[right]) {
      left += 1;
      right += 1;
      continue;
    }

    edits += 1;
    if (edits > 1) return false;

    if (a.length > b.length) left += 1;
    else if (a.length < b.length) right += 1;
    else {
      left += 1;
      right += 1;
    }
  }

  return edits + (a.length - left) + (b.length - right) <= 1;
}
