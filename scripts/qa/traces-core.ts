/**
 * Reads agent traces from Langfuse and finds the turns worth a look, with what
 * is needed to fix each one: the link, the conversation, what the customer
 * sent, what was answered, and the step that failed or took the time.
 *
 * Pure apart from `fetchObservations`, so the rules are unit-tested.
 */

/** One row of `GET /api/public/v2/observations` (fields core, basic, io, metadata). */
export interface ObservationRow {
  id: string;
  traceId: string;
  projectId?: string;
  parentObservationId: string | null;
  name: string;
  type: string;
  level: string;
  statusMessage?: string | null;
  startTime: string;
  endTime?: string | null;
  environment?: string;
  sessionId?: string | null;
  isRootObservation?: boolean;
  totalPrice?: number | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
}

export type ProblemKind =
  'error' | 'warning' | 'slow' | 'no-reply' | 'handoff' | 'owner-note' | 'photo-not-read';

export interface Problem {
  kind: ProblemKind;
  /** What happened, in one line. */
  what: string;
  /** The step it happened in, with its own time. */
  step: { name: string; ms: number | null; message: string | null } | null;
}

export interface TraceReport {
  traceId: string;
  url: string | null;
  name: string;
  at: string;
  ms: number | null;
  hotel: string | null;
  channel: string | null;
  /** The conversation (Langfuse session): open it in the inbox. */
  conversationId: string | null;
  environment: string | null;
  input: string | null;
  output: string | null;
  cost: number;
  /** A photo turn: what it matched, how close, and where its time went. */
  photo: string | null;
  /** The slowest steps, so a slow turn shows where the time went. */
  slowest: Array<{ name: string; ms: number }>;
  problems: Problem[];
}

export interface CheckOptions {
  /** A turn slower than this is reported. */
  slowMs: number;
  baseUrl: string;
}

/** Problems worth a look, worst first. */
const SEVERITY: ProblemKind[] = [
  'error',
  'no-reply',
  'photo-not-read',
  'warning',
  'slow',
  'handoff',
  'owner-note',
];

/** Above this, a turn is worth a look whatever else happened. Only errors fail the check. */
export const FAILING: ReadonlySet<ProblemKind> = new Set(['error', 'no-reply']);

const msBetween = (row: ObservationRow) =>
  row.endTime ? new Date(row.endTime).getTime() - new Date(row.startTime).getTime() : null;

function text(value: unknown, max = 160): string | null {
  if (value === null || value === undefined || value === '') return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function parsed(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string') return null;
  try {
    const json: unknown = JSON.parse(value);
    return json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const meta = (row: ObservationRow, key: string) => {
  const value = row.metadata?.[key];
  return typeof value === 'string' ? value : value === undefined ? undefined : value;
};

/** Groups the rows by trace and reports each one. Pure. */
export function readTraces(rows: ObservationRow[], options: CheckOptions): TraceReport[] {
  const byTrace = new Map<string, ObservationRow[]>();
  for (const row of rows) {
    const list = byTrace.get(row.traceId) ?? [];
    list.push(row);
    byTrace.set(row.traceId, list);
  }
  const reports: TraceReport[] = [];
  for (const [traceId, list] of byTrace) {
    const root =
      list.find((row) => row.isRootObservation || !row.parentObservationId) ??
      [...list].sort((a, b) => a.startTime.localeCompare(b.startTime))[0];
    const steps = list.filter((row) => row !== root);
    const problems: Problem[] = [];
    const step = (row: ObservationRow): Problem['step'] => ({
      name: row.name,
      ms: msBetween(row),
      message: text(row.statusMessage, 300),
    });

    for (const row of list) {
      if (row.level === 'ERROR') {
        problems.push({
          kind: 'error',
          what: text(row.statusMessage, 300) ?? `${row.name} failed`,
          step: step(row),
        });
      } else if (row.level === 'WARNING') {
        problems.push({
          kind:
            row.name === 'read-photo' || row.name === 'find-by-photo'
              ? 'photo-not-read'
              : 'warning',
          what:
            text(row.statusMessage, 300) ??
            `${row.name}: ${text(parsed(row.output)?.match ?? row.output, 80) ?? 'warning'}`,
          step: step(row),
        });
      }
    }

    const ms = msBetween(root);
    const slowest = steps
      .map((row) => ({ name: row.name, ms: msBetween(row) ?? 0 }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 3);
    if (ms !== null && ms > options.slowMs) {
      problems.push({
        kind: 'slow',
        what: `took ${(ms / 1000).toFixed(1)} s${slowest[0] ? `, most in ${slowest[0].name} (${(slowest[0].ms / 1000).toFixed(1)} s)` : ''}`,
        step: null,
      });
    }

    const isTurn = root.name === 'answer-guest';
    if (isTurn && root.endTime && (root.output === null || root.output === undefined)) {
      problems.push({
        kind: 'no-reply',
        what: 'the turn ended without a reply in the trace',
        step: null,
      });
    }
    const handoff = meta(root, 'handoffReason');
    if (isTurn && typeof handoff === 'string' && handoff) {
      problems.push({ kind: 'handoff', what: `handed to a person: ${handoff}`, step: null });
    }
    if (isTurn && meta(root, 'ownerAttention') === true) {
      problems.push({ kind: 'owner-note', what: 'the owner was asked to look', step: null });
    }

    problems.sort((a, b) => SEVERITY.indexOf(a.kind) - SEVERITY.indexOf(b.kind));
    const search = list.find((row) => row.name === 'find-by-photo');
    const projectId = root.projectId ?? list.find((row) => row.projectId)?.projectId;
    reports.push({
      traceId,
      url: projectId
        ? `${options.baseUrl.replace(/\/+$/, '')}/project/${projectId}/traces/${traceId}`
        : null,
      name: root.name,
      at: root.startTime,
      ms,
      hotel: (meta(root, 'hotel') as string | undefined) ?? null,
      channel: (meta(root, 'channel') as string | undefined) ?? null,
      conversationId: root.sessionId ?? null,
      environment: root.environment ?? null,
      input: text(root.input),
      output: text(root.output),
      cost: list.reduce((sum, row) => sum + (row.totalPrice ?? 0), 0),
      photo: search ? describePhoto(search) : null,
      slowest,
      problems,
    });
  }
  return reports.sort((a, b) => b.at.localeCompare(a.at));
}

/** "sure: SAR-103 0.972, SAR-101 0.818 · vectors 2.5 s (loaded)". Pure. */
export function describePhoto(row: ObservationRow): string {
  const output = parsed(row.output) ?? {};
  const top = Array.isArray(output.top)
    ? (output.top as Array<{ code?: string; score?: number }>)
        .map((item) => `${item.code} ${item.score?.toFixed(3)}`)
        .join(', ')
    : '';
  // Langfuse returns nested metadata flattened ("timings.vectorsMs"); accept both.
  const flat = Object.entries(row.metadata ?? {}).filter(([key]) => key.startsWith('timings.'));
  const metadata =
    parsed(row.metadata?.timings ?? null) ??
    (flat.length
      ? Object.fromEntries(flat.map(([key, value]) => [key.slice('timings.'.length), value]))
      : null);
  const time = metadata
    ? (
        [
          ['limit', metadata.limitMs],
          ['model', metadata.embedMs],
          ['products', metadata.productsMs],
          ['vectors', metadata.vectorsMs],
        ] as Array<[string, unknown]>
      )
        .flatMap(([name, ms]) =>
          typeof ms === 'number' && ms >= 300 ? [`${name} ${(ms / 1000).toFixed(1)} s`] : [],
        )
        .concat(metadata.cached === false ? ['vectors loaded (not cached)'] : [])
        .join(', ')
    : '';
  const match = typeof output.match === 'string' ? output.match : '?';
  return [`${match}${top ? `: ${top}` : ''}`, time].filter(Boolean).join(' · ');
}

export interface ShopSummary {
  hotel: string;
  turns: number;
  withProblems: number;
  p50Ms: number | null;
  p95Ms: number | null;
  cost: number;
}

/** Per shop or hotel: how many turns, how fast, how much. Pure. */
export function summarise(reports: TraceReport[]): ShopSummary[] {
  const byHotel = new Map<string, TraceReport[]>();
  for (const report of reports.filter((item) => item.name === 'answer-guest')) {
    const key = report.hotel ?? '(none)';
    byHotel.set(key, [...(byHotel.get(key) ?? []), report]);
  }
  const at = (sorted: number[], q: number) =>
    sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
  return [...byHotel].map(([hotel, list]) => {
    const times = list.map((item) => item.ms ?? 0).sort((a, b) => a - b);
    return {
      hotel,
      turns: list.length,
      withProblems: list.filter((item) =>
        item.problems.some((p) => !['handoff', 'owner-note'].includes(p.kind)),
      ).length,
      p50Ms: at(times, 0.5),
      p95Ms: at(times, 0.95),
      cost: list.reduce((sum, item) => sum + item.cost, 0),
    };
  });
}

/** Every observation in the window, page by page. Read-only. */
export async function fetchObservations(options: {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  from: Date;
  to: Date;
  environment?: string;
  maxPages?: number;
}): Promise<ObservationRow[]> {
  const auth = `Basic ${Buffer.from(`${options.publicKey}:${options.secretKey}`).toString('base64')}`;
  const rows: ObservationRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < (options.maxPages ?? 50); page += 1) {
    const query = new URLSearchParams({
      fields: 'core,basic,io,metadata',
      fromStartTime: options.from.toISOString(),
      toStartTime: options.to.toISOString(),
      limit: '100',
    });
    if (options.environment) query.set('environment', options.environment);
    if (cursor) query.set('cursor', cursor);
    const response = await fetch(
      `${options.baseUrl.replace(/\/+$/, '')}/api/public/v2/observations?${query.toString()}`,
      { headers: { authorization: auth }, signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok) {
      throw new Error(
        `Langfuse answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
      );
    }
    const body = (await response.json()) as {
      data?: ObservationRow[];
      meta?: { cursor?: string | null };
    };
    rows.push(...(body.data ?? []));
    cursor = body.meta?.cursor ?? null;
    if (!cursor || !body.data?.length) break;
  }
  return rows;
}
