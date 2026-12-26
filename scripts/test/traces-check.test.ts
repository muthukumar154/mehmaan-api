/**
 * The Langfuse check: which turns it reports, and that each report carries
 * what is needed to fix it. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describePhoto, readTraces, summarise, type ObservationRow } from '../qa/traces-core';

const at = (second: number) => new Date(Date.UTC(2026, 11, 24, 10, 0, second)).toISOString();
const options = { slowMs: 10_000, baseUrl: 'https://jp.cloud.langfuse.com/' };

function turn(
  traceId: string,
  root: Partial<ObservationRow>,
  steps: Array<Partial<ObservationRow>> = [],
): ObservationRow[] {
  const base = {
    traceId,
    projectId: 'proj',
    type: 'SPAN',
    level: 'DEFAULT',
    environment: 'development',
    sessionId: 'conv-1',
  };
  return [
    {
      ...base,
      id: `${traceId}-root`,
      parentObservationId: null,
      isRootObservation: true,
      name: 'answer-guest',
      startTime: at(0),
      endTime: at(2),
      input: 'KUR-101 evlo?',
      output: 'KUR-101 price ₹1,299.',
      metadata: { hotel: 'rebel', channel: 'whatsapp' },
      ...root,
    },
    ...steps.map((step, index) => ({
      ...base,
      id: `${traceId}-${index}`,
      parentObservationId: `${traceId}-root`,
      name: 'step',
      startTime: at(0),
      endTime: at(1),
      ...step,
    })),
  ];
}

void test('a clean turn has no problems; the link and conversation are there', () => {
  const [report] = readTraces(turn('t1', {}), options);
  assert.deepEqual(report.problems, []);
  assert.equal(report.url, 'https://jp.cloud.langfuse.com/project/proj/traces/t1');
  assert.equal(report.conversationId, 'conv-1');
  assert.equal(report.hotel, 'rebel');
  assert.equal(report.input, 'KUR-101 evlo?');
});

void test('an error names the step and its message', () => {
  const [report] = readTraces(
    turn('t2', {}, [
      { name: 'generate-completion', level: 'ERROR', statusMessage: 'OpenAI 429: rate limited' },
    ]),
    options,
  );
  assert.equal(report.problems[0].kind, 'error');
  assert.equal(report.problems[0].what, 'OpenAI 429: rate limited');
  assert.equal(report.problems[0].step?.name, 'generate-completion');
});

void test('a slow turn says where the time went', () => {
  const [report] = readTraces(
    turn('t3', { endTime: at(17) }, [
      { name: 'read-photo', startTime: at(0), endTime: at(12) },
      { name: 'find-by-photo', startTime: at(12), endTime: at(13) },
    ]),
    options,
  );
  assert.equal(report.problems[0].kind, 'slow');
  assert.match(report.problems[0].what, /took 17\.0 s, most in read-photo \(12\.0 s\)/);
  assert.deepEqual(
    report.slowest.map((step) => step.name),
    ['read-photo', 'find-by-photo'],
  );
});

void test('a photo that could not be read, a missing reply, a handoff and an owner note', () => {
  const reports = readTraces(
    [
      ...turn('photo', { input: '[photo]' }, [
        { name: 'find-by-photo', level: 'WARNING', output: { match: 'failed' } },
      ]),
      ...turn('silent', { output: null }),
      ...turn('person', { metadata: { hotel: 'rebel', handoffReason: 'complaint' } }),
      ...turn('note', { metadata: { hotel: 'rebel', ownerAttention: true } }),
    ],
    options,
  );
  const kinds = Object.fromEntries(reports.map((r) => [r.traceId, r.problems.map((p) => p.kind)]));
  assert.deepEqual(kinds.photo, ['photo-not-read']);
  assert.match(
    reports.find((r) => r.traceId === 'photo')!.problems[0].what,
    /find-by-photo: failed/,
  );
  assert.deepEqual(kinds.silent, ['no-reply']);
  assert.deepEqual(kinds.person, ['handoff']);
  assert.deepEqual(kinds.note, ['owner-note']);
  // Handoffs and owner notes are normal work, not problems with the agent.
  const [rebel] = summarise(reports);
  assert.equal(rebel.turns, 4);
  assert.equal(rebel.withProblems, 2);
});

void test('a photo turn says what it matched and where the time went', () => {
  const [report] = readTraces(
    turn('p', { input: '[photo]' }, [
      {
        name: 'find-by-photo',
        output: JSON.stringify({
          match: 'sure',
          top: [
            { code: 'SAR-103', score: 0.972 },
            { code: 'SAR-101', score: 0.818 },
          ],
        }),
        metadata: {
          timings: { limitMs: 530, embedMs: 140, productsMs: 120, vectorsMs: 2500, cached: false },
        },
      },
    ]),
    options,
  );
  assert.equal(
    report.photo,
    'sure: SAR-103 0.972, SAR-101 0.818 · limit 0.5 s, vectors 2.5 s, vectors loaded (not cached)',
  );
  assert.equal(describePhoto({ ...report, output: { match: 'failed' } } as never), 'failed');
  // As Langfuse returns it: nested metadata flattened into dotted keys.
  assert.equal(
    describePhoto({
      output: { match: 'similar', top: [{ code: 'KUR-101', score: 0.873 }] },
      metadata: {
        'timings.vectorsMs': 2240,
        'timings.productsMs': 811,
        'timings.embedMs': 139,
        'timings.cached': false,
      },
    } as never),
    'similar: KUR-101 0.873 · products 0.8 s, vectors 2.2 s, vectors loaded (not cached)',
  );
});
