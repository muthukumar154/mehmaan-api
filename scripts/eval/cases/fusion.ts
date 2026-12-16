import {
  cosineSimilarity,
  mmrSelect,
  reciprocalRankFusion,
  type MmrCandidate,
} from '../../../src/knowledge/fusion';
import {
  lexicalCoverage,
  stem,
  stripHeadingPath,
  tokenise,
  withinOneEdit,
} from '../../../src/common/text';
import { supportsIterativeScan, vectorScanPlan } from '../../../src/knowledge/knowledge.repository';
import {
  applyRelevanceFloor,
  buildContext,
  type RankedChunk,
} from '../../../src/knowledge/retrieval.service';
import { assert, assertAlmostEqual, assertEqual } from '../assert';

const BUDGET_QUERY = ['resturant'];

export const fusionCase = {
  name: 'fusion',
  run(): void {
    // ── RRF ────────────────────────────────────────────────────────────
    const fused = reciprocalRankFusion(
      [
        [{ id: 'a' }, { id: 'b' }],
        [{ id: 'b' }, { id: 'c' }],
      ],
      60,
    );

    assertEqual(fused.length, 3, 'union size');
    assertEqual(fused[0].item.id, 'b', 'consistent item wins');
    assertAlmostEqual(fused[0].score, 1 / 62 + 1 / 61, 'b accumulates both ranks', 1e-12);
    assertAlmostEqual(fused[1].score, 1 / 61, 'a keeps first-list rank', 1e-12);
    assertEqual(fused[0].ranks[0], 2, 'b rank in first list');
    assertEqual(fused[0].ranks[1], 1, 'b rank in second list');
    assertEqual(fused[1].ranks[1], null, 'missing rank is null');

    // Ties break deterministically by id, not by input order.
    const tie = reciprocalRankFusion([[{ id: 'z' }], [{ id: 'a' }]], 60);
    assertAlmostEqual(tie[0].score, tie[1].score, 'symmetric scores tie', 1e-12);
    assertEqual(tie[0].item.id, 'a', 'tie broken by id');

    // Empty inputs are harmless.
    assertEqual(reciprocalRankFusion([[], []]).length, 0, 'no candidates');

    // ── Cosine ─────────────────────────────────────────────────────────
    assertAlmostEqual(cosineSimilarity([1, 0], [1, 0]), 1, 'identical vectors', 1e-12);
    assertAlmostEqual(cosineSimilarity([1, 0], [0, 1]), 0, 'orthogonal vectors', 1e-12);
    assertAlmostEqual(cosineSimilarity([1, 0], [-1, 0]), -1, 'opposite vectors', 1e-12);
    assertAlmostEqual(cosineSimilarity([0, 0], [1, 1]), 0, 'zero vector', 1e-12);

    // ── MMR ────────────────────────────────────────────────────────────
    const nearDuplicates: MmrCandidate[] = [
      { id: 'a', embedding: [1, 0, 0], relevance: 1.0 },
      { id: 'a2', embedding: [0.99, 0.01, 0], relevance: 0.99 },
      { id: 'b', embedding: [0, 1, 0], relevance: 0.8 },
      { id: 'c', embedding: [0, 0, 1], relevance: 0.6 },
    ];

    const diverse = mmrSelect(nearDuplicates, 2, 0.7);
    assertEqual(diverse.length, 2, 'mmr limit');
    assertEqual(diverse[0].id, 'a', 'mmr keeps top relevance first');
    assertEqual(diverse[1].id, 'b', 'mmr avoids the near-duplicate');

    // Lambda 1 degenerates to pure relevance; lambda 0 to pure diversity.
    const relevanceOnly = mmrSelect(nearDuplicates, 2, 1);
    assertEqual(
      relevanceOnly.map((item) => item.id).join(','),
      'a,a2',
      'lambda 1 is relevance order',
    );

    const diversityOnly = mmrSelect(nearDuplicates, 2, 0);
    assertEqual(diversityOnly[0].id, 'a', 'lambda 0 still starts with best');
    assertEqual(diversityOnly[1].id, 'b', 'lambda 0 picks orthogonal second');

    assertEqual(mmrSelect(nearDuplicates, 0, 0.7).length, 0, 'zero limit');
    assertEqual(mmrSelect(nearDuplicates, 10, 0.7).length, 4, 'limit above candidate count');

    // ── Text helpers ───────────────────────────────────────────────────
    assertEqual(stem('dogs'), 'dog', 'plural folded');
    assertEqual(stem('rates'), 'rate', 'plural rate');
    assertEqual(stem('classes'), 'class', 'sses folded');
    assertEqual(stem('policies'), 'policy', 'ies folded');
    assertEqual(stem('bus'), 'bus', 'us not stripped');

    assert(tokenise('Can I bring my DOG?').includes('dog'), 'stopwords removed, lowercased');
    assert(!tokenise('the and of').length, 'only stopwords yields nothing');

    assert(withinOneEdit('resturant', 'restaurant'), 'typo is one edit');
    assert(!withinOneEdit('cat', 'dog'), 'unrelated words differ by more than one edit');
    assert(!withinOneEdit('checkin', 'checkout'), 'more than one edit');

    assertAlmostEqual(
      lexicalCoverage(BUDGET_QUERY, tokenise('Neem restaurant timings are 7am to 11pm')),
      1,
      'typo coverage',
      1e-12,
    );
    assertAlmostEqual(
      lexicalCoverage(['airport', 'pickup'], tokenise('Free parking for guests')),
      0,
      'no coverage',
      1e-12,
    );
    assertAlmostEqual(lexicalCoverage([], tokenise('anything')), 0, 'empty query coverage', 1e-12);

    // Heading paths are metadata, not answer text: a child section must not
    // match the parent's words.
    assertEqual(
      stripHeadingPath('Breakfast > Room service\nRoom service runs 24 hours.'),
      'Room service runs 24 hours.',
      'heading path stripped',
    );
    assertAlmostEqual(
      lexicalCoverage(
        ['breakfast', 'time'],
        tokenise(stripHeadingPath('Breakfast > Room service\nRoom service runs 24 hours.')),
      ),
      0,
      'parent heading does not create a hit',
      1e-12,
    );

    // ── Context assembly ───────────────────────────────────────────────
    const chunks = [
      makeChunk('c1', 'Dining', 'Breakfast is from 7:00 am to 10:30 am.'),
      makeChunk('c2', 'Pets', 'Pets are not allowed except assistance dogs.'),
    ];
    const context = buildContext(chunks, [
      { id: 'o1', title: 'Pool closed', body: 'The pool is closed for maintenance until 5 Dec.' },
    ]);

    assert(context.text.startsWith('CURRENT HOTEL NOTICES'), 'overrides first');
    assert(context.text.includes('Pool closed'), 'override body included');
    assert(context.text.includes('[1] Dining'), 'first excerpt numbered');
    assert(context.text.includes('[2] Pets'), 'second excerpt numbered');
    assertEqual(context.usedChunkIds.join(','), 'c1,c2', 'used ids reported');

    // The budget is respected and unused chunks are reported truthfully.
    const tight = buildContext(chunks, [], 60);
    assert(tight.text.length <= 160, 'budget respected');
    assertEqual(tight.usedChunkIds.length, 1, 'only one chunk fits');

    assertEqual(
      buildContext([], []).text,
      'KNOWLEDGE BASE EXCERPTS: none matched',
      'empty context says nothing matched',
    );

    // ── Relevance floor ────────────────────────────────────────────────
    const scored = (id: string, score: number) => ({ id, score });
    const floorInput = reciprocalRankFusion([
      [
        scored('weak-vector-only', 0.1),
        scored('strong-vector', 0.6),
        scored('weak-but-keyword', 0.05),
      ],
      [scored('weak-but-keyword', 3)],
      [scored('trigram-only', 0.7)],
    ]);
    const kept = applyRelevanceFloor(floorInput, 0.25).map((entry) => entry.item.id);
    assert(!kept.includes('weak-vector-only'), 'weak vector-only match dropped');
    assert(kept.includes('strong-vector'), 'strong vector match kept');
    assert(kept.includes('weak-but-keyword'), 'keyword match kept despite weak cosine');
    assert(kept.includes('trigram-only'), 'lexical-only match kept');
    assertEqual(
      applyRelevanceFloor(floorInput, 0).length,
      floorInput.length,
      'floor 0 keeps everything',
    );

    // ── Vector scan plan by pgvector version ───────────────────────────
    assert(supportsIterativeScan('0.8.0'), '0.8.0 iterative');
    assert(supportsIterativeScan('0.10.1'), '0.10 iterative');
    assert(supportsIterativeScan('1.0.0'), '1.0 iterative');
    assert(!supportsIterativeScan('0.7.4'), '0.7 not iterative');
    assert(!supportsIterativeScan(null), 'unknown not iterative');
    assert(!supportsIterativeScan('garbage'), 'unparseable not iterative');

    const modern = vectorScanPlan('0.8.0', 30);
    assert(modern.iterative, 'modern plan iterative');
    assert(
      modern.settings.includes('SET LOCAL hnsw.iterative_scan = relaxed_order'),
      'modern plan sets iterative scan',
    );
    const legacy = vectorScanPlan('0.7.0', 30);
    assertEqual(
      legacy.settings.join(';'),
      'SET LOCAL hnsw.ef_search = 120',
      'legacy widens ef_search',
    );
    assertEqual(
      vectorScanPlan(null, 5).settings[0],
      'SET LOCAL hnsw.ef_search = 100',
      'ef_search has a floor of 100',
    );
    assertEqual(
      vectorScanPlan(null, 5_000).settings[0],
      'SET LOCAL hnsw.ef_search = 1000',
      'ef_search capped at 1000',
    );
  },
};

function makeChunk(id: string, sourceTitle: string, content: string): RankedChunk {
  return {
    id,
    sourceId: `source-${id}`,
    sourceTitle,
    sourceType: 'faq',
    chunkIndex: 0,
    content,
    score: 1,
    ranks: [1, null, null],
  };
}
