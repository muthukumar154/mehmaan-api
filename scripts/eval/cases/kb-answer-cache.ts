import { ConfigService } from '../../../src/config/config.service';
import {
  AnswerCacheService,
  answerFingerprint,
  canServeAnswer,
  canStoreAnswer,
  hasPersonalData,
  normaliseQuestion,
  type ServeCheck,
  type StoreCheck,
} from '../../../src/knowledge/answer-cache.service';
import { EmbeddingsService } from '../../../src/llm/embeddings.service';
import { kbClient } from '../../../src/prisma/kb.client';
import { assert, assertEqual } from '../assert';
import { kbSchemaMissing } from '../kb-schema';

/**
 * Answer cache: who may be served, what may be stored, what the fingerprint
 * covers, and (against the real database) exact hits, fingerprint isolation,
 * expiry and purge.
 */

const SERVE: ServeCheck = {
  orchestrated: true,
  bookingForm: false,
  bookingStep: false,
  catalogueAnswer: false,
  followUp: false,
  bookingInProgress: false,
  handoff: false,
  question: 'What time does the pool open?',
};

const STORE: StoreCheck = {
  ...SERVE,
  route: { primary: 'info', secondary: null },
  verification: { ran: true, skipped: null, unsupported: [] },
  degraded: [],
  needsHuman: false,
  inquiryAction: null,
  quoteShown: false,
  bookingCaptured: false,
  formLink: false,
  matchedChunks: 3,
  guardFlags: [],
};

const FINGERPRINT = {
  kbVersion: 7,
  overrides: [{ id: 'n1' }, { id: 'n2' }],
  agentConfig: { tone: 'warm', orchestrator: true },
  maxReplyChars: null,
  supportsInteractive: true,
};

export const kbAnswerCacheCase = {
  name: 'kb-answer-cache',
  async run(): Promise<void> {
    // ── Question handling ──────────────────────────────────────────────
    assertEqual(normaliseQuestion('  Is the POOL open?!  '), 'is the pool open', 'normalised');
    assertEqual(normaliseQuestion('नाश्ता कब है?'), 'नाश्ता कब है', 'non-latin letters kept');
    assert(hasPersonalData('send it to guest@example.com'), 'email is personal');
    assert(hasPersonalData('call me on 98765 43210'), 'phone is personal');
    assert(hasPersonalData('+91-98765-43210'), 'formatted phone is personal');
    assert(!hasPersonalData('is room 204 sea facing'), 'room number is not');
    assert(!hasPersonalData('breakfast 7 to 10:30 for 2 adults'), 'times and counts are not');

    // ── Who is served ──────────────────────────────────────────────────
    assert(canServeAnswer(SERVE), 'plain question is servable');
    const blockers: Array<[keyof ServeCheck, unknown, string]> = [
      ['orchestrated', false, 'single-prompt hotels'],
      ['bookingForm', true, 'booking form'],
      ['bookingStep', true, 'booking button'],
      ['catalogueAnswer', true, 'catalogue answer'],
      ['followUp', true, 'follow-up question'],
      ['bookingInProgress', true, 'stay in progress'],
      ['handoff', true, 'handoff'],
      ['question', 'ok', 'too short'],
      ['question', 'my number is 9876543210, is the pool open', 'personal data'],
    ];
    for (const [key, value, label] of blockers) {
      assert(!canServeAnswer({ ...SERVE, [key]: value }), `not served: ${label}`);
    }

    // ── What is stored ─────────────────────────────────────────────────
    assert(canStoreAnswer(STORE), 'verified Info answer is stored');
    assert(
      canStoreAnswer({
        ...STORE,
        verification: { ran: false, skipped: 'grounded', unsupported: [] },
      }),
      'grounded without a verifier call is stored',
    );
    const storeBlockers: Array<[Partial<StoreCheck>, string]> = [
      [
        { verification: { ran: false, skipped: 'budget', unsupported: [] } },
        'verifier skipped for budget',
      ],
      [{ verification: { ran: false, skipped: 'disabled', unsupported: [] } }, 'verifier disabled'],
      [{ degraded: ['verifier_failed'] }, 'verifier failed'],
      [{ verification: { ran: true, skipped: null, unsupported: ['spa'] } }, 'unsupported claim'],
      [{ verification: null }, 'no verification report'],
      [{ route: { primary: 'info', secondary: 'booking' } }, 'two agents'],
      [{ route: { primary: 'booking', secondary: null } }, 'booking route'],
      [{ route: null }, 'no route'],
      [{ needsHuman: true }, 'handoff'],
      [{ inquiryAction: 'cancel' }, 'inquiry action'],
      [{ quoteShown: true }, 'live quote'],
      [{ bookingCaptured: true }, 'booking captured'],
      [{ formLink: true }, 'booking form link'],
      [{ matchedChunks: 0 }, 'nothing retrieved'],
      [{ guardFlags: ['injection'] }, 'guard flag'],
      [{ followUp: true }, 'follow-up'],
    ];
    for (const [patch, label] of storeBlockers) {
      assert(!canStoreAnswer({ ...STORE, ...patch }), `not stored: ${label}`);
    }

    // ── Fingerprint ────────────────────────────────────────────────────
    const base = answerFingerprint(FINGERPRINT);
    assertEqual(answerFingerprint({ ...FINGERPRINT }), base, 'stable');
    assertEqual(
      answerFingerprint({
        ...FINGERPRINT,
        overrides: [{ id: 'n2' }, { id: 'n1' }],
        agentConfig: { orchestrator: true, tone: 'warm' },
      }),
      base,
      'order of notices and config keys does not matter',
    );
    const changes: Array<[Partial<typeof FINGERPRINT>, string]> = [
      [{ kbVersion: 8 }, 'knowledge changed'],
      [{ overrides: [{ id: 'n1' }] }, 'notice ended'],
      [{ agentConfig: { tone: 'formal', orchestrator: true } }, 'settings changed'],
      [{ maxReplyChars: 1000 } as never, 'channel limit'],
      [{ supportsInteractive: false }, 'channel without buttons'],
    ];
    for (const [patch, label] of changes) {
      assert(
        answerFingerprint({ ...FINGERPRINT, ...patch }) !== base,
        `fingerprint changes: ${label}`,
      );
    }

    // ── Against the database ───────────────────────────────────────────
    const missing = await kbSchemaMissing();
    if (missing) {
      console.log(`  database part skipped: ${missing}`);
      return;
    }

    process.env.EMBEDDING_PROVIDER = 'fake';
    const hotelId = `kb-eval-cache-${Date.now()}`;
    const config = new ConfigService();
    const cache = new AnswerCacheService(new EmbeddingsService(config), config);
    const decision = { reply: 'The pool opens at 7 am.', intent: 'amenities', confidence: 0.9 };
    const stored = {
      hotelId,
      language: 'en',
      question: 'What time does the pool open?',
      fingerprint: base,
      answer: decision.reply,
      decision,
    };

    try {
      await cache.store(stored);
      const hit = await cache.lookup({ ...stored, question: 'what time does the POOL open' });
      assertEqual(hit?.match, 'exact', 'same question after normalising is an exact hit');
      assertEqual(hit?.answer, decision.reply, 'answer returned');
      assertEqual(hit?.decision?.intent, 'amenities', 'decision returned');

      assertEqual(
        await cache.lookup({
          ...stored,
          fingerprint: answerFingerprint({ ...FINGERPRINT, kbVersion: 8 }),
        }),
        null,
        'a changed knowledge base misses',
      );
      assertEqual(
        await cache.lookup({ ...stored, hotelId: `${hotelId}-other` }),
        null,
        'another hotel never sees the answer',
      );
      assertEqual(
        await cache.lookup({ ...stored, language: 'hi' }),
        null,
        'another language misses',
      );
      assertEqual(
        await cache.lookup({ ...stored, question: 'Do you allow pets in the rooms?' }),
        null,
        'an unrelated question misses',
      );

      await cache.store({ ...stored, answer: 'The pool opens at 6 am.' });
      assertEqual(
        (await cache.lookup(stored))?.answer,
        'The pool opens at 6 am.',
        'storing again replaces the row',
      );
      assertEqual(
        await kbClient.knowledgeAnswerCache.count({ where: { hotelId } }),
        1,
        'one row per question and fingerprint',
      );

      // Expiry: the lookup filter (> now()) and the purge (<= now()) meet
      // exactly, both on the database clock.
      await kbClient.$executeRaw`
        UPDATE knowledge_answer_cache SET expires_at = now() WHERE hotel_id = ${hotelId}
      `;
      assertEqual(await cache.lookup(stored), null, 'expired row is not served');
      assert((await cache.purgeExpired()) >= 1, 'expired row is purged');
      assertEqual(await kbClient.knowledgeAnswerCache.count({ where: { hotelId } }), 0, 'gone');

      await cache.store(stored);
      assertEqual(await cache.purgeHotel(hotelId), 1, 'knowledge change purges the hotel');
    } finally {
      await kbClient.knowledgeAnswerCache.deleteMany({ where: { hotelId } });
    }
  },
};
