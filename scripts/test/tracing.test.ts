/**
 * Unit tests for Langfuse tracing: structure, masking, scores and the rule that
 * tracing never changes a reply. Nothing here uses the network.
 * Run: pnpm test:unit
 */
import 'reflect-metadata';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';

import { OrchestratorService } from '../../src/agent/orchestrator/orchestrator.service';
import { ReplyJudgeService } from '../../src/agent/reply-judge.service';
import { redact, redactForTrace, redactValue } from '../../src/common/redact';
import type { ConfigService } from '../../src/config/config.service';
import { correctedTraceId } from '../../src/conversation/staff-correction.service';
import type { Conversation, Hotel } from '../../src/generated/prisma-mongo';
import { ModelService } from '../../src/llm/model.service';
import {
  installTracing,
  maskNames,
  observe,
  score,
  startTrace,
  stopTracing,
} from '../../src/observability/tracing';
import { tracingOptions } from '../../src/observability/langfuse.service';
import { datasetItemId, replayScores } from '../qa/langfuse-run';
import type { ReplayResult } from '../qa/replay-core';

// Stands in for Sentry: the global tracer, which must never see agent spans.
const globalSpans = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(
  new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(globalSpans)] }),
);

type Scored = {
  name: string;
  value: unknown;
  traceId?: string;
  comment?: string;
  dataType?: string;
};

function install(sampleRate = 1) {
  const spans = new InMemorySpanExporter();
  const scores: Scored[] = [];
  installTracing({
    processor: new SimpleSpanProcessor(spans),
    client: {
      score: { create: (data: Scored) => void scores.push(data) },
      flush: () => Promise.resolve(),
    } as never,
    environment: 'test',
    sampleRate,
  });
  return { spans, scores };
}

const originalFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await stopTracing();
  globalSpans.reset();
});

const attr = (span: ReadableSpan, key: string) => span.attributes[`langfuse.observation.${key}`];
const named = (spans: InMemorySpanExporter, name: string) => {
  const found = spans.getFinishedSpans().find((span) => span.name === name);
  assert.ok(
    found,
    `span ${name} in ${spans
      .getFinishedSpans()
      .map((span) => span.name)
      .join()}`,
  );
  return found;
};
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

const config = (extra: Record<string, unknown> = {}) =>
  ({
    llmProvider: 'openai',
    llmFallbackProvider: 'gemini',
    openAiApiKey: 'test-openai',
    geminiApiKey: 'test-gemini',
    llmModel: undefined,
    llmTemperature: 0,
    isProduction: false,
    langfuseJudgeSampleRate: 1,
    ...extra,
  }) as unknown as ConfigService;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const openAi = (content: string) =>
  json({
    choices: [{ message: { content } }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 60 },
    },
  });

void test('off: the function runs once and the global tracer sees nothing', async () => {
  let runs = 0;
  const result = await startTrace({ name: 'answer-guest', input: 'secret' }, (root) => {
    assert.equal(root.traceId, null);
    return observe('step', 'span', { input: 'secret' }, () => {
      runs += 1;
      return Promise.resolve('reply');
    });
  });
  assert.equal(result, 'reply');
  assert.equal(runs, 1);
  assert.equal(globalSpans.getFinishedSpans().length, 0);
});

void test('parallel steps nest under their own parents, also in parallel', async () => {
  const { spans } = install();
  await startTrace({ name: 'answer-guest' }, async () => {
    await Promise.all(
      ['a', 'b'].map((id) =>
        observe(`step-${id}`, 'chain', {}, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return observe(`call-${id}`, 'generation', {}, () => Promise.resolve(id));
        }),
      ),
    );
  });
  const root = named(spans, 'answer-guest');
  assert.equal(parentOf(root), undefined);
  for (const id of ['a', 'b']) {
    const step = named(spans, `step-${id}`);
    assert.equal(parentOf(step), root.spanContext().spanId);
    assert.equal(parentOf(named(spans, `call-${id}`)), step.spanContext().spanId);
  }
  assert.equal(globalSpans.getFinishedSpans().length, 0);
});

void test('the real processor puts session, hotel and environment on every step', async () => {
  const exporter = new InMemorySpanExporter();
  const processor = new LangfuseSpanProcessor({
    publicKey: 'pk',
    secretKey: 'sk',
    environment: 'staging',
    release: 'staging-v1.4.0',
    exporter,
    exportMode: 'immediate',
    mask: ({ data }) => redactValue(data),
  });
  installTracing({ processor });
  await startTrace(
    {
      name: 'answer-guest',
      input: 'call 9876543210',
      sessionId: 'conversation-1',
      userId: 'lead-1',
      tags: ['web'],
      shared: { hotel: 'pilot' },
    },
    () => observe('retrieve-knowledge', 'retriever', {}, () => Promise.resolve()),
  );
  await processor.forceFlush();
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(span.attributes['session.id'], 'conversation-1');
    assert.equal(span.attributes['user.id'], 'lead-1');
    assert.equal(span.attributes['langfuse.environment'], 'staging');
    assert.equal(span.attributes['langfuse.release'], 'staging-v1.4.0');
    assert.equal(span.attributes['langfuse.trace.metadata.hotel'], '"pilot"');
  }
  assert.equal(attr(named(exporter, 'answer-guest'), 'input'), 'call <PHONE>');
});

void test('an unsampled outer span (Sentry) does not drop or adopt the trace', async () => {
  const { spans } = install();
  const outer = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: TraceFlags.NONE };
  const traceId = await context.with(trace.setSpanContext(context.active(), outer), () =>
    startTrace({ name: 'answer-guest' }, (root) => Promise.resolve(root.traceId)),
  );
  assert.ok(traceId);
  assert.notEqual(traceId, outer.traceId);
  assert.equal(parentOf(named(spans, 'answer-guest')), undefined);
});

void test('a step outside a trace is not recorded', async () => {
  const { spans } = install();
  assert.equal(await observe('embedding', 'embedding', {}, () => Promise.resolve(1)), 1);
  assert.equal(spans.getFinishedSpans().length, 0);
});

void test('an unsampled trace has no id, so it gets no scores', async () => {
  const { spans, scores } = install(0);
  await startTrace({ name: 'answer-guest' }, (root) => {
    assert.equal(root.traceId, null);
    score({ traceId: root.traceId, name: 'handoff', value: true });
    return Promise.resolve();
  });
  assert.equal(spans.getFinishedSpans().length, 0);
  assert.equal(scores.length, 0);
});

void test('an error is recorded, redacted and rethrown', async () => {
  const { spans } = install();
  await assert.rejects(
    startTrace({ name: 'answer-guest' }, () => Promise.reject(new Error('no reply to 9876543210'))),
    /9876543210/,
  );
  const root = named(spans, 'answer-guest');
  assert.equal(attr(root, 'level'), 'ERROR');
  assert.equal(attr(root, 'status_message'), 'no reply to <PHONE>');
});

void test('a broken processor never changes the reply', async () => {
  let runs = 0;
  const boom = () => {
    throw new Error('processor down');
  };
  installTracing({
    processor: { onStart: boom, onEnd: boom, forceFlush: boom, shutdown: boom },
  });
  const reply = await startTrace({ name: 'answer-guest' }, () =>
    observe('step', 'span', {}, () => {
      runs += 1;
      return Promise.resolve('reply');
    }),
  );
  assert.equal(reply, 'reply');
  assert.equal(runs, 1);
});

void test('an unreachable Langfuse neither delays nor fails the reply', async () => {
  installTracing({
    processor: new LangfuseSpanProcessor({
      publicKey: 'pk',
      secretKey: 'sk',
      baseUrl: 'http://127.0.0.1:1',
      timeout: 1,
    }),
  });
  const started = performance.now();
  assert.equal(await startTrace({ name: 'answer-guest' }, () => Promise.resolve('reply')), 'reply');
  assert.ok(performance.now() - started < 200);
  await stopTracing(500);
});

void test('masking: guest details go, stay details stay', () => {
  const names = ['Ravi Kumar'];
  assert.equal(
    redactForTrace('Ravi here, +91 98765 43210 or ravi@x.com', names),
    '<NAME> here, <PHONE> or <EMAIL>',
  );
  const stay = 'Stay 2026-12-20 2026-12-25, 2 adults, ₹4,500 per night, room 204';
  assert.equal(redact(stay), stay);
  assert.equal(redact('2026-12-20 98765 43210'), '2026-12-20 <PHONE>');
  assert.equal(redactForTrace('https://h.com/book/aB3_x-9.z'), 'https://h.com/book/<TOKEN>');
  assert.equal(redactForTrace('bad key sk-proj-abcdef123456'), 'bad key <KEY>');
  assert.deepEqual(redactValue({ a: ['9876543210', 3, null], b: { c: 'ok' } }), {
    a: ['<PHONE>', 3, null],
    b: { c: 'ok' },
  });
});

void test('names learned during the turn are masked from then on', async () => {
  const { spans, scores } = install();
  await startTrace({ name: 'answer-guest' }, async (root) => {
    maskNames(['Meera']);
    root.update({ output: 'Hello Meera' });
    await observe('step', 'span', { input: 'Meera asked' }, () => Promise.resolve());
    score({ traceId: root.traceId, name: 'x', value: true, comment: 'Meera', names: ['Meera'] });
  });
  assert.equal(attr(named(spans, 'answer-guest'), 'output'), 'Hello <NAME>');
  assert.equal(attr(named(spans, 'step'), 'input'), '<NAME> asked');
  assert.equal(scores[0].comment, '<NAME>');
});

void test('failover shows both attempts; cached tokens are not counted twice', async () => {
  const { spans } = install();
  globalThis.fetch = ((url: string) =>
    Promise.resolve(
      String(url).includes('openai')
        ? json({ error: 'bad key sk-proj-abcdef123456' }, 401)
        : json({
            candidates: [{ content: { parts: [{ text: 'hi' }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
          }),
    )) as typeof fetch;
  const models = new ModelService(config());
  const request = { system: 's', messages: [{ role: 'user' as const, content: 'm' }] };
  const result = await startTrace({ name: 'answer-guest' }, () => models.complete(request));
  assert.equal(result.provider, 'gemini');
  const [failed, answered] = spans
    .getFinishedSpans()
    .filter((span) => span.name === 'generate-completion');
  assert.equal(attr(failed, 'level'), 'ERROR');
  assert.ok(!String(attr(failed, 'status_message')).includes('sk-proj'));
  assert.equal(attr(answered, 'output'), 'hi');

  spans.reset();
  globalThis.fetch = () => Promise.resolve(openAi('hi'));
  await startTrace({ name: 'answer-guest' }, () => models.complete(request));
  assert.deepEqual(JSON.parse(String(attr(named(spans, 'generate-completion'), 'usage_details'))), {
    input: 40,
    output: 20,
    input_cached_tokens: 60,
  });
});

void test('an orchestrated turn shows its steps, and a JSON repair as a second call', async () => {
  const { spans } = install();
  const reply = JSON.stringify({
    reply: 'Hello! How can I help?',
    intent: 'smalltalk',
    confidence: 0.9,
    needsHuman: false,
  });
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.resolve(openAi(calls === 1 ? 'not json' : reply));
  };
  const hotel = {
    id: 'h1',
    slug: 'test',
    name: 'Test Hotel',
    timezone: 'Asia/Kolkata',
    persona: { agentName: 'Asha', tone: 'warm', defaultLocale: 'en', locales: ['en'] },
    provider: { type: 'none', showPrices: false },
    contact: {},
    agent: { orchestrator: true },
  } as unknown as Hotel;
  const result = await startTrace({ name: 'answer-guest' }, () =>
    new OrchestratorService(new ModelService(config())).run({
      hotel,
      conversation: { id: 'c1', channel: 'web', context: null } as unknown as Conversation,
      history: [],
      message: 'hello',
      context: '',
    }),
  );
  assert.equal(result.modelCalls, 2);
  const orchestrator = named(spans, 'orchestrate-reply').spanContext().spanId;
  const step = named(spans, `answer-${result.route.primary}`);
  for (const span of [named(spans, 'check-input'), step, named(spans, 'check-prices')]) {
    assert.equal(parentOf(span), orchestrator);
  }
  const generations = spans
    .getFinishedSpans()
    .filter((span) => span.name === 'generate-completion');
  assert.deepEqual(generations.map(parentOf), [
    step.spanContext().spanId,
    step.spanContext().spanId,
  ]);
});

void test('the judge grades into the original trace and respects its sample rate', async () => {
  const { spans, scores } = install();
  const verdict = { correct: null, grounded: 1, helpful: 4, note: 'ok' };
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.resolve(openAi(JSON.stringify(verdict)));
  };
  const live = {
    traceId: 'turn-trace',
    sessionId: 'h1:whatsapp:919800000000',
    message: 'm',
    reply: 'r',
    context: 'k',
    names: [],
  };
  const judge = (rate: number) => {
    const settings = config({ langfuseJudgeSampleRate: rate });
    return new ReplyJudgeService(new ModelService(settings), settings);
  };
  await judge(0).grade(live);
  await judge(0.1).grade(live, () => 0.5);
  await judge(1).grade({ ...live, traceId: null });
  assert.equal(calls, 0);

  await judge(0.1).grade(live, () => 0.05);
  assert.equal(calls, 1);
  assert.deepEqual(
    scores.map(({ name, value, traceId }) => ({ name, value, traceId })),
    [
      { name: 'judge_helpful', value: 4, traceId: 'turn-trace' },
      { name: 'judge_grounded', value: 1, traceId: 'turn-trace' },
    ],
  );
  assert.equal(parentOf(named(spans, 'judge-reply')), undefined);

  globalThis.fetch = () => Promise.resolve(openAi('not json'));
  await judge(1).grade(live);
  assert.equal(scores.length, 2);
});

void test('staff correction: only a prompt staff reply to a traced, non-handoff answer', () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 15, 10, minutes));
  const staff = { id: 's', role: 'staff', text: 'Actually 8 am', createdAt: at(10) };
  const bot = (payload: object, minutes = 5) => ({
    id: 'a',
    role: 'agent',
    text: '7 am',
    payload,
    createdAt: at(minutes),
  });
  const traced = { traceId: 't1', needsHuman: false };
  assert.equal(correctedTraceId('s', [staff, bot(traced)]), 't1');
  assert.equal(correctedTraceId('s', [staff, bot({ ...traced, needsHuman: true })]), null);
  assert.equal(correctedTraceId('s', [staff, bot({})]), null);
  assert.equal(correctedTraceId('s', [staff, bot(traced, -60 * 25)]), null);
  assert.equal(correctedTraceId('missing', [staff, bot(traced)]), null);
  for (const role of ['guest', 'staff']) {
    const between = { id: 'x', role, text: 'ok', createdAt: at(7) };
    assert.equal(correctedTraceId('s', [staff, between, bot(traced)]), null, role);
  }
});

void test('replay scores and dataset ids', () => {
  const result = {
    error: null,
    needsHuman: false,
    unsupported: 1,
    factCheck: 'stripped',
    judge: { correct: 0, grounded: 1, helpful: 3, note: null },
  } as unknown as ReplayResult;
  assert.deepEqual(
    Object.fromEntries(replayScores(result).map(({ name, value }) => [name, value])),
    {
      replay_error: 0,
      handoff: 0,
      unsupported_claims: 1,
      price_violation: 1,
      judge_helpful: 3,
      judge_grounded: 1,
      judge_correct: 0,
    },
  );
  assert.deepEqual(
    replayScores({ ...result, error: 'boom' }).map(({ name, value }) => [name, value]),
    [['replay_error', 1]],
  );
  assert.notEqual(datasetItemId('a', '1'), datasetItemId('b', '1'));
});

void test('tracing starts with the deployed release; without keys it does not start', () => {
  const config = {
    langfusePublicKey: 'pk',
    langfuseSecretKey: 'sk',
    langfuseBaseUrl: 'https://jp.cloud.langfuse.com',
    langfuseEnvironment: 'production',
    langfuseSampleRate: 1,
    appRelease: 'production-v1.4.0',
  };
  assert.equal(tracingOptions(config)?.release, 'production-v1.4.0');
  assert.equal(tracingOptions({ ...config, appRelease: undefined })?.release, undefined);
  assert.equal(tracingOptions({ ...config, langfuseSecretKey: undefined }), null);
});

void test('a word is sent as a categorical score', () => {
  const { scores } = install();
  score({ traceId: 't1', name: 'photo_match', value: 'similar' });
  score({ traceId: 't1', name: 'handoff', value: false });
  assert.deepEqual(
    scores.map(({ name, value, dataType }) => [name, value, dataType]),
    [
      ['photo_match', 'similar', 'CATEGORICAL'],
      ['handoff', 0, 'BOOLEAN'],
    ],
  );
});
