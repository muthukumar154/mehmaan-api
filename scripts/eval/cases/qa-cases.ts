import 'reflect-metadata';
import { OrchestratorService } from '../../../src/agent/orchestrator/orchestrator.service';
import { ConfigService } from '../../../src/config/config.service';
import type { RetrievedContext } from '../../../src/conversation/turn.service';
import type { Hotel } from '../../../src/generated/prisma-mongo';
import { retrievalQuery, type HistoryTurn } from '../../../src/knowledge/follow-up';
import { ModelService } from '../../../src/llm/model.service';
import {
  buildCase,
  gapHash,
  redact,
  selectCases,
  type QaCase,
  type StoredMessage,
} from '../../qa/cases';
import { estimateCalls, renderMarkdown, replayAll, summarize } from '../../qa/replay-core';
import { assert, assertEqual } from '../assert';

/**
 * The real-chat test set tooling: redaction, case building and tagging, the
 * sample, and a replay with the deterministic model. No real data, no network.
 */

const T0 = new Date('2026-11-20T08:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function message(
  id: string,
  role: string,
  text: string,
  minutes: number,
  payload?: unknown,
): StoredMessage {
  return { id, role, text, createdAt: at(minutes), payload };
}

const HOTEL = {
  id: 'h-qa',
  slug: 'qa-hotel',
  name: 'QA House',
  timezone: 'Asia/Kolkata',
  address: { city: 'Jaipur', mapsUrl: null },
  contact: { website: null },
  persona: {
    agentName: 'Asha',
    tone: 'warm',
    greeting: null,
    signOff: null,
    defaultLocale: 'en',
    locales: ['en', 'hi'],
    useEmoji: false,
  },
  provider: { type: 'none', defaultRoomId: null, showPrices: true },
  agent: { orchestrator: false, maxModelCalls: 3 },
} as unknown as Hotel;

const KB = [
  'KNOWLEDGE BASE EXCERPTS:',
  '[1] Breakfast Menu',
  '# Breakfast',
  'Breakfast is served from 7:00 am to 10:30 am in the courtyard. The buffet costs ₹450 per person.',
].join('\n');

export const qaCasesCase = {
  name: 'qa-cases',
  async run(): Promise<void> {
    // ── Redaction ────────────────────────────────────────────────────────
    const redactions: Array<[string, string]> = [
      ['Mail me at ravi.k+stay@gmail.com please', 'Mail me at <EMAIL> please'],
      ['Call +91 98765 43210 after 6', 'Call <PHONE> after 6'],
      ['my number is 9876543210', 'my number is <PHONE>'],
      ['Card 4111 1111 1111 1111 exp 12/28', 'Card <CARD> exp 12/28'],
      ['Hi, this is Ravi Kumar', 'Hi, this is <NAME> <NAME>'],
      [
        'Check-in 12/01/2026, 2 adults, room 204, ₹4,500',
        'Check-in 12/01/2026, 2 adults, room 204, ₹4,500',
      ],
      ['Breakfast 7:00 to 10:30, call 0141 2345', 'Breakfast 7:00 to 10:30, call 0141 2345'],
    ];
    for (const [input, expected] of redactions) {
      assertEqual(redact(input, ['Ravi Kumar']), expected, `redact: ${input}`);
    }

    // ── Case building and tags ───────────────────────────────────────────
    const thread: StoredMessage[] = [
      message('g1', 'guest', 'Hi, I am Ravi. What time is breakfast?', 0),
      message('a1', 'agent', 'Breakfast is served from 7:00 to 10:30 am in the courtyard.', 1, {
        intent: 'dining',
        needsHuman: false,
        confidence: 0.9,
        route: { primary: 'info' },
        modelCalls: 2,
        verification: { unsupported: [] },
        factCheck: { action: 'none' },
        degraded: [],
      }),
      message('g2', 'guest', 'kitna hai?', 2),
      message('a2', 'agent', 'The hotel team will confirm that for you shortly.', 3, {
        intent: 'dining',
        needsHuman: true,
        confidence: 0.2,
        degraded: ['orchestrator_fallback'],
      }),
      message('s1', 'staff', 'Hi Ravi, the breakfast buffet is ₹450 per person.', 30),
      message('g3', 'guest', 'Thanks! Call me on 9876543210', 40),
      message('a3', 'agent', 'You are welcome!', 41, { needsHuman: false }),
    ];
    const gapHashes = new Set([gapHash('Kitna hai')]);
    const build = (id: string) =>
      buildCase({
        reply: thread.find((item) => item.id === id)!,
        thread,
        hotelSlug: 'qa-hotel',
        channel: 'whatsapp',
        names: ['Ravi'],
        gapHashes,
      });

    const followUp = build('a2');
    assert(followUp, 'case built for a2');
    assertEqual(followUp.message, 'kitna hai?', 'answered guest message');
    assertEqual(followUp.history.length, 2, 'turns before the guest message');
    assertEqual(
      followUp.history[0].text,
      'Hi, I am <NAME>. What time is breakfast?',
      'history is redacted',
    );
    assertEqual(
      followUp.staffReply,
      'Hi <NAME>, the breakfast buffet is ₹450 per person.',
      'staff reference picked and redacted',
    );
    for (const tag of ['handoff', 'knowledge_gap', 'fallback', 'follow_up'] as const) {
      assert(followUp.tags.includes(tag), `a2 tagged ${tag}: ${followUp.tags.join(',')}`);
    }
    assert(
      !followUp.tags.includes('staff_corrected'),
      'a handoff answered by staff is not a correction',
    );

    const first = build('a1');
    assert(first, 'case built for a1');
    assertEqual(
      first.staffReply,
      null,
      'staff message after the next guest turn is not a reference',
    );
    assertEqual(first.tags.length, 0, 'a good first answer is untagged');
    assertEqual(first.bot.route, 'info', 'route captured');
    assertEqual(first.bot.modelCalls, 2, 'calls captured');

    const last = build('a3');
    assert(last, 'case built for a3');
    assertEqual(last.message, 'Thanks! Call me on <PHONE>', 'phone redacted in the message');

    assertEqual(
      buildCase({
        reply: message('w', 'agent', 'Welcome!', 0),
        thread: [message('w', 'agent', 'Welcome!', 0)],
        hotelSlug: 'qa-hotel',
        channel: 'web',
        names: [],
        gapHashes,
      }),
      null,
      'a reply with no guest message is skipped',
    );

    const late: StoredMessage[] = [
      message('g', 'guest', 'Is there a gym?', 0),
      message('a', 'agent', 'The hotel team will confirm.', 1, { needsHuman: true }),
      message('s', 'staff', 'Yes, open 6 am to 10 pm.', 60 * 25),
    ];
    const lateCase = buildCase({
      reply: late[1],
      thread: late,
      hotelSlug: 'qa-hotel',
      channel: 'web',
      names: [],
      gapHashes,
    });
    assertEqual(lateCase?.staffReply, null, 'staff after 24 hours is not a reference');

    // ── Sample ───────────────────────────────────────────────────────────
    const pool = [followUp, first, last, { ...first, id: 'x2' }, { ...first, id: 'x3' }];
    let tick = 0;
    const sample = selectCases(pool, {
      sampleRate: 0.5,
      limit: 10,
      random: () => (tick++ % 2 ? 0.9 : 0.1),
    });
    assert(sample.includes(followUp), 'tagged cases always kept');
    assertEqual(sample.length, 1 + 2, 'half of the four untagged cases sampled');
    assertEqual(selectCases(pool, { sampleRate: 1, limit: 2 }).length, 2, 'limit applies');

    // ── Replay with the deterministic model ──────────────────────────────
    process.env.LLM_PROVIDER = 'fake';
    const models = new ModelService(new ConfigService());
    let retrievals = 0;
    const turns = {
      retrieveContext: (
        _hotel: unknown,
        text: string,
        history: HistoryTurn[],
        options: { followUp?: boolean; now?: Date } = {},
      ): Promise<RetrievedContext> => {
        retrievals += 1;
        const plan = options.followUp
          ? retrievalQuery(text, history, options.now)
          : { query: text, followUp: false, reason: null };
        return Promise.resolve({
          contextText: KB,
          chunks: [{ title: 'Breakfast Menu', type: 'dining' }],
          overrides: [],
          matchedChunks: 1,
          degraded: [],
          retrieval: plan,
        });
      },
    };
    const cases: QaCase[] = [followUp, first, last];
    const variants = [
      { mode: 'legacy' as const, followUp: true },
      { mode: 'orchestrator' as const, followUp: true },
      { mode: 'orchestrator' as const, followUp: false },
    ];
    assertEqual(
      estimateCalls(3, variants, HOTEL, true),
      3 * (1 + 3 + 3 + 3),
      'cost estimate is an upper bound',
    );

    const results = await replayAll(
      cases,
      variants,
      {
        turns,
        orchestrator: new OrchestratorService(models),
        model: models,
        hotel: HOTEL,
      },
      { judge: true },
    );
    assertEqual(results.length, 9, 'every case × variant replayed');
    assertEqual(retrievals, 9, 'retrieval ran for each replay');
    assertEqual(
      results.filter((result) => result.error).length,
      0,
      `no errors: ${results
        .map((r) => r.error)
        .filter(Boolean)
        .join('; ')}`,
    );
    assert(
      results.every((result) => result.reply && result.judge),
      'every reply answered and graded',
    );
    const followed = results.find(
      (r) => r.caseId === 'a2' && r.variant === 'orchestrator · follow-up on',
    );
    assertEqual(followed?.followUp, true, 'follow-up search used for the follow-up case');
    const unfollowed = results.find(
      (r) => r.caseId === 'a2' && r.variant === 'orchestrator · follow-up off',
    );
    assertEqual(unfollowed?.followUp, false, 'switch off respected');
    assert(
      results.filter((r) => r.variant.startsWith('legacy')).every((r) => r.modelCalls === 1),
      'legacy is one call',
    );

    const report = summarize('qa-hotel', results);
    assertEqual(report.variants.length, 3, 'one summary per variant');
    assert(
      report.variants.every((v) => v.cases === 3 && v.helpfulAvg !== null),
      'summaries filled',
    );
    assert(
      report.byTag.some((row) => row.tag === 'follow_up' && row.cases === 1),
      'per-tag breakdown',
    );
    const markdown = renderMarkdown(report);
    assert(
      markdown.includes('| Variant |') && markdown.includes('## By tag'),
      'markdown report rendered',
    );
  },
};
