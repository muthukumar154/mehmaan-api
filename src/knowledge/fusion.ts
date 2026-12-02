/**
 * Ranking mechanics used by retrieval. Pure functions only, so the maths is
 * testable without a database, an embedding provider or a network call.
 */

export interface Scored {
  id: string;
  score: number;
}

export interface Fused<T> {
  item: T;
  score: number;
  /** Rank in each input list, 1-based; null when the list did not contain it. */
  ranks: Array<number | null>;
}

/**
 * Reciprocal Rank Fusion.
 *
 * Chunk scores from vector, full-text and trigram search are not comparable
 * (cosine, ts_rank_cd and trigram similarity live on different scales), so RRF
 * fuses positions instead: score = Σ 1 / (k + rank). k=60 is the value from the
 * original TREC work and dampens the head of each list.
 */
export function reciprocalRankFusion<T extends { id: string }>(
  lists: T[][],
  k = 60,
): Array<Fused<T>> {
  if (k <= 0) throw new Error('RRF k must be positive.');

  const byId = new Map<string, Fused<T>>();

  lists.forEach((list, listIndex) => {
    list.forEach((item, position) => {
      const rank = position + 1;
      const existing = byId.get(item.id);
      if (existing) {
        existing.score += 1 / (k + rank);
        existing.ranks[listIndex] = rank;
        return;
      }

      const ranks: Array<number | null> = lists.map(() => null);
      ranks[listIndex] = rank;
      byId.set(item.id, { item, score: 1 / (k + rank), ranks });
    });
  });

  return [...byId.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.item.id.localeCompare(b.item.id);
  });
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new Error('Vectors must have the same length.');
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface MmrCandidate {
  id: string;
  embedding: number[];
  /**
   * Ceiling of the similarity range that the relevance/redundancy trade-off
   * assumes. Cosine similarity is the other term, so relevance must live on the
   * same 0..1 scale or λ stops meaning anything. Callers normalise once, before
   * selection; normalising inside the loop would change the scale as candidates
   * are removed and make the comparison between rounds meaningless.
   */
  relevance: number;
}

/**
 * Maximal Marginal Relevance.
 *
 * Plain top-k retrieval returns five near-identical chunks from the same FAQ
 * entry, which wastes context and hides the one chunk that answers the
 * question. MMR picks greedily: λ·relevance − (1−λ)·max similarity to what is
 * already selected.
 *
 * `relevance` is expected to be min-max normalised to 0..1 by the caller.
 */
export function mmrSelect(candidates: MmrCandidate[], limit: number, lambda = 0.7): MmrCandidate[] {
  if (limit <= 0) return [];
  if (lambda < 0 || lambda > 1) throw new Error('MMR lambda must be between 0 and 1.');

  const selected: MmrCandidate[] = [];
  const remaining = [...candidates];

  while (selected.length < limit && remaining.length) {
    let bestIndex = 0;
    let bestScore = Number.NEGATIVE_INFINITY;

    remaining.forEach((candidate, index) => {
      const relevance = Math.min(1, Math.max(0, candidate.relevance));
      const redundancy = selected.length
        ? Math.max(
            ...selected.map((chosen) => cosineSimilarity(candidate.embedding, chosen.embedding)),
          )
        : 0;
      const score = lambda * relevance - (1 - lambda) * redundancy;

      // Deterministic tie-break: prefer the earlier candidate, which is the
      // higher-ranked one coming out of RRF.
      if (score > bestScore + 1e-12) {
        bestScore = score;
        bestIndex = index;
      }
    });

    selected.push(remaining[bestIndex]);
    remaining.splice(bestIndex, 1);
  }

  return selected;
}
