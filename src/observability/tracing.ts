import { context, createContextKey, trace, type Context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  TraceIdRatioBasedSampler,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { LangfuseClient } from '@langfuse/client';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import {
  propagateAttributes,
  setLangfuseTracerProvider,
  startObservation,
  type LangfuseGenerationAttributes,
  type LangfuseObservation,
  type LangfuseObservationType,
} from '@langfuse/tracing';
import { redactValue } from '../common/redact';

/**
 * Agent traces in Langfuse.
 *
 * `startTrace` opens one trace (a guest turn); `observe` adds a step inside it.
 * They are plain functions, not a provider, so services built by hand (evals,
 * scripts) need no extra wiring. With tracing off they only call `fn`.
 *
 * Langfuse gets its own tracer provider. Sentry owns the global one, and guest
 * text must never reach it, so nothing here may fall back to the global tracer.
 *
 * Tracing must never change a reply: every SDK call is guarded, and the traced
 * function runs exactly once whatever the SDK does.
 */

export interface ObservationUpdate extends Pick<
  LangfuseGenerationAttributes,
  'input' | 'output' | 'metadata' | 'model' | 'modelParameters' | 'level' | 'statusMessage'
> {
  usageDetails?: Record<string, number>;
}

export interface Observation {
  /** Null when tracing is off or this trace was not sampled. */
  readonly traceId: string | null;
  update(attributes: ObservationUpdate): void;
}

export interface TracingOptions {
  publicKey: string;
  secretKey: string;
  baseUrl?: string;
  environment: string;
  release?: string;
  sampleRate?: number;
}

export interface ScoreInput {
  traceId: string | null | undefined;
  name: string;
  /** A word ('sure', 'none'…) is sent as a categorical score. */
  value: number | boolean | string;
  comment?: string | null;
  /** Contact names to mask in the comment. */
  names?: Array<string | null | undefined>;
}

interface Runtime {
  provider: BasicTracerProvider;
  client: Pick<LangfuseClient, 'score' | 'flush'> | null;
  environment: string;
}

/** Per-trace state, carried by the async context. */
interface TraceState {
  names: Array<string | null | undefined>;
}

const STATE = createContextKey('mehmaan.trace-state');
const NOOP: Observation = { traceId: null, update: () => undefined };

let runtime: Runtime | null = null;

/** Starts sending traces. Returns the API client, for dataset runs. */
export function startTracing(options: TracingOptions): LangfuseClient {
  const { publicKey, secretKey, baseUrl, environment } = options;
  const client = new LangfuseClient({ publicKey, secretKey, baseUrl });
  installTracing({
    processor: new LangfuseSpanProcessor({
      publicKey,
      secretKey,
      baseUrl,
      environment,
      release: options.release,
      // Everything recorded here is already redacted with the guest's names;
      // this second pass covers spans the Langfuse SDK creates itself.
      mask: ({ data }) => redactValue(data),
      mediaUploadEnabled: false,
    }),
    client,
    environment,
    sampleRate: options.sampleRate,
  });
  return client;
}

/** The wiring behind `startTracing`; tests pass an in-memory processor. */
export function installTracing(options: {
  processor: SpanProcessor;
  client?: Runtime['client'];
  environment?: string;
  sampleRate?: number;
}): void {
  const provider = new BasicTracerProvider({
    sampler: new TraceIdRatioBasedSampler(options.sampleRate ?? 1),
    spanProcessors: [options.processor],
  });
  // In the API, Sentry has already registered a context manager and this is
  // refused, which is fine: any manager works. Scripts have none.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  setLangfuseTracerProvider(provider);
  runtime = {
    provider,
    client: options.client ?? null,
    environment: options.environment ?? 'development',
  };
}

export function tracingEnabled(): boolean {
  return runtime !== null;
}

/** Sends what is queued and turns tracing off. Never throws, never hangs. */
export async function stopTracing(timeoutMs = 3_000): Promise<void> {
  const current = runtime;
  if (!current) return;
  runtime = null;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([
      // Async wrappers, so a processor that throws outright is settled too.
      (async () => current.provider.shutdown())(),
      (async () => current.client?.flush())(),
    ]),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  setLangfuseTracerProvider(null);
}

export interface TraceInput {
  name: string;
  type?: LangfuseObservationType;
  input?: unknown;
  metadata?: Record<string, unknown>;
  /** Short labels copied to every step. Not masked: never guest details. */
  shared?: Record<string, string>;
  /** Groups traces. Not masked: a guest turn's is `business:channel:channelUser` (see `traceIdentity`). */
  sessionId?: string | null;
  /** Not masked: a guest turn's is the channel user (a phone number on WhatsApp). */
  userId?: string | null;
  tags?: string[];
  /** Contact names to mask everywhere in this trace. */
  names?: Array<string | null | undefined>;
}

/** Runs `fn` as the root of a new trace. */
export function startTrace<T>(
  input: TraceInput,
  fn: (observation: Observation) => Promise<T>,
): Promise<T> {
  if (!runtime) return fn(NOOP);
  const state: TraceState = { names: [...(input.names ?? [])] };
  const parent = guarded(() => {
    // Without this the trace would hang under Sentry's request span, whose
    // sampling decision (usually "no") is not ours.
    const clean = trace.deleteSpan(context.active()).setValue(STATE, state);
    return context.with(clean, () =>
      propagateAttributes(
        {
          traceName: input.name,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.userId ? { userId: input.userId } : {}),
          ...(input.tags?.length ? { tags: input.tags } : {}),
          ...(input.shared ? { metadata: input.shared } : {}),
        },
        () => context.active(),
      ),
    );
  });
  if (!parent) return fn(NOOP);
  return record(parent, state, input.name, input.type ?? 'agent', input, fn);
}

/** Runs `fn` as a step of the current trace; outside a trace it only runs `fn`. */
export function observe<T>(
  name: string,
  type: LangfuseObservationType,
  attributes: ObservationUpdate,
  fn: (observation: Observation) => Promise<T>,
): Promise<T> {
  const parent = runtime ? context.active() : null;
  const state = parent?.getValue(STATE) as TraceState | undefined;
  if (!parent || !state) return fn(NOOP);
  return record(parent, state, name, type, attributes, fn);
}

/**
 * Lets `observe` record under a span the Langfuse SDK opened itself (one item
 * of an experiment run) instead of one from `startTrace`.
 */
export function continueTrace<T>(fn: () => Promise<T>): Promise<T> {
  if (!runtime) return fn();
  const state: TraceState = { names: [] };
  return context.with(context.active().setValue(STATE, state), fn);
}

/** Masks these names too, from here to the end of the current trace. */
export function maskNames(names: Array<string | null | undefined>): void {
  (context.active().getValue(STATE) as TraceState | undefined)?.names.push(...names);
}

/** Attaches a score to a trace. Does nothing without a trace id. */
export function score(input: ScoreInput): void {
  const { traceId, value } = input;
  if (!runtime?.client || !traceId) return;
  const { client, environment } = runtime;
  guarded(() =>
    client.score.create({
      id: `${traceId}-${input.name}`,
      traceId,
      name: input.name,
      ...(typeof value === 'string'
        ? { value, dataType: 'CATEGORICAL' as const }
        : { value: Number(value), dataType: typeof value === 'boolean' ? 'BOOLEAN' : 'NUMERIC' }),
      environment,
      ...(input.comment ? { comment: redactValue(input.comment, input.names) as string } : {}),
    }),
  );
}

async function record<T>(
  parent: Context,
  state: TraceState,
  name: string,
  type: LangfuseObservationType,
  attributes: ObservationUpdate,
  fn: (observation: Observation) => Promise<T>,
): Promise<T> {
  const span = guarded(
    () =>
      context.with(parent, () =>
        startObservation(name, pick(attributes, state), { asType: type as 'generation' }),
      ) as LangfuseObservation,
  );
  if (!span) return fn(NOOP);

  const observation: Observation = {
    traceId: span.otelSpan.isRecording() ? span.traceId : null,
    update: (update) => {
      guarded(() => (span as { update(a: unknown): unknown }).update(pick(update, state)));
    },
  };
  try {
    return await context.with(trace.setSpan(parent, span.otelSpan), () => fn(observation));
  } catch (error) {
    observation.update({ level: 'ERROR', statusMessage: (error as Error)?.message ?? 'failed' });
    throw error;
  } finally {
    guarded(() => span.end());
  }
}

/** Only known attributes, each redacted. */
function pick(attributes: ObservationUpdate, state: TraceState): ObservationUpdate {
  const { input, output, metadata, model, modelParameters, level, statusMessage, usageDetails } =
    attributes;
  const clean = (value: unknown) => redactValue(value, state.names);
  return {
    ...(input !== undefined ? { input: clean(input) } : {}),
    ...(output !== undefined ? { output: clean(output) } : {}),
    ...(metadata ? { metadata: clean(metadata) as Record<string, unknown> } : {}),
    ...(model ? { model } : {}),
    ...(modelParameters ? { modelParameters } : {}),
    ...(level ? { level } : {}),
    ...(statusMessage ? { statusMessage: clean(statusMessage) as string } : {}),
    ...(usageDetails ? { usageDetails } : {}),
  };
}

function guarded<T>(run: () => T): T | null {
  try {
    return run();
  } catch {
    return null;
  }
}
