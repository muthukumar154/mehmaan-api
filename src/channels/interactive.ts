import type { InteractiveLimits, InteractiveOption, OutboundInteractive } from './channel.types';

/**
 * Interactive reply planning.
 *
 * The model proposes choices; this module decides whether they can be rendered
 * safely on the channel. It is pure so the limits can be evaluated without a
 * model, a database or Meta. Anything that does not fit becomes plain text.
 */

export interface CandidateOption {
  title?: string | null;
  value?: string | null;
  description?: string | null;
}

export interface CandidateCta {
  label?: string | null;
  url?: string | null;
}

export interface CandidateFlow {
  cta?: string | null;
}

export interface PlanInteractiveInput {
  body: string;
  options?: CandidateOption[] | null;
  cta?: CandidateCta | null;
  flow?: CandidateFlow | null;
  /** Null/undefined means the channel cannot render interactive messages. */
  limits?: InteractiveLimits | null;
  /** Present only when the hotel has a published Flow configured. */
  flowConfig?: { id: string; token: string } | null;
  /** URLs the CTA may point at. Anything else is dropped. */
  allowedUrls?: string[];
}

/** One plan per message, in priority order: flow, cta, buttons/list, text. */
export function planInteractive(input: PlanInteractiveInput): OutboundInteractive | null {
  const limits = input.limits;
  if (!limits) return null;

  const body = input.body?.trim();
  if (!body || body.length > limits.bodyChars) return null;

  return (
    planFlow(body, input.flow, input.flowConfig, limits) ??
    planCta(body, input.cta, input.allowedUrls, limits) ??
    planChoices(body, input.options, limits)
  );
}

function planFlow(
  body: string,
  flow: CandidateFlow | null | undefined,
  config: { id: string; token: string } | null | undefined,
  limits: InteractiveLimits,
): OutboundInteractive | null {
  if (!flow || !config?.id) return null;
  const cta = flow.cta?.trim();
  if (!cta || cta.length > limits.flowCtaChars) return null;
  return {
    kind: 'flow',
    body,
    flow: { id: config.id, token: config.token, cta },
  };
}

function planCta(
  body: string,
  cta: CandidateCta | null | undefined,
  allowedUrls: string[] | undefined,
  limits: InteractiveLimits,
): OutboundInteractive | null {
  if (!cta) return null;
  const label = cta.label?.trim();
  const url = normalizeHttpsUrl(cta.url);
  if (!label || label.length > limits.ctaLabelChars || !url) return null;

  const allowed = (allowedUrls ?? [])
    .map((candidate) => normalizeHttpsUrl(candidate))
    .filter((candidate): candidate is string => Boolean(candidate));
  if (!allowed.includes(url)) return null;

  return { kind: 'cta_url', body, cta: { label, url } };
}

function planChoices(
  body: string,
  raw: CandidateOption[] | null | undefined,
  limits: InteractiveLimits,
): OutboundInteractive | null {
  const options = normalizeOptions(raw, limits);
  if (!options.length) return null;

  if (
    options.length <= limits.maxButtons &&
    options.every((option) => option.title.length <= limits.buttonTitleChars)
  ) {
    return { kind: 'buttons', body, options };
  }

  if (
    options.length >= 4 &&
    options.length <= limits.maxRows &&
    options.every((option) => option.title.length <= limits.rowTitleChars)
  ) {
    return { kind: 'list', body, buttonLabel: listButtonLabel(body, limits), options };
  }

  return null;
}

function normalizeOptions(
  raw: CandidateOption[] | null | undefined,
  limits: InteractiveLimits,
): InteractiveOption[] {
  const seen = new Set<string>();
  const options: InteractiveOption[] = [];

  for (const item of raw ?? []) {
    const title = item?.title?.trim();
    // A title that cannot fit any row is unusable; drop it rather than send a
    // truncated label the guest has to guess at.
    if (!title || title.length > limits.rowTitleChars) continue;

    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const value = item.value?.trim() || title;
    if (value.length > 300) continue;

    const description = item.description?.trim() || null;
    options.push({
      id: `o${options.length + 1}`,
      title,
      value,
      description: description ? truncate(description, limits.rowDescriptionChars) : null,
    });

    if (options.length >= limits.maxRows) break;
  }

  return options;
}

/** A list needs a short opener button; match the script of the reply. */
function listButtonLabel(body: string, limits: InteractiveLimits): string {
  const label = /[\u0900-\u097F]/.test(body) ? 'विकल्प' : 'Options';
  return truncate(label, limits.listButtonChars);
}

export function normalizeHttpsUrl(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max * 0.6 ? space : cut.length).trim()}…`;
}

// ── stored payload readers ───────────────────────────────────────────────────

/** The model's raw proposals from an outbound message payload. */
export function readCandidates(payload: unknown): {
  options: CandidateOption[];
  cta: CandidateCta | null;
  flow: CandidateFlow | null;
} {
  if (!isRecord(payload)) return { options: [], cta: null, flow: null };

  const options = Array.isArray(payload.options)
    ? payload.options.map((option) => {
        if (typeof option === 'string') return { title: option, value: option };
        if (!isRecord(option)) return { title: null, value: null, description: null };
        return {
          title: asString(option.title),
          value: asString(option.value),
          description: asString(option.description),
        };
      })
    : [];

  const cta = isRecord(payload.cta)
    ? { label: asString(payload.cta.label), url: asString(payload.cta.url) }
    : null;
  const flow = isRecord(payload.flow) ? { cta: asString(payload.flow.cta) } : null;

  return { options, cta, flow };
}

/** What was actually sent, used to resolve a guest's tap. */
export function readStoredInteractive(payload: unknown): {
  kind: OutboundInteractive['kind'] | null;
  options: InteractiveOption[];
} {
  if (!isRecord(payload)) return { kind: null, options: [] };
  const interactive = payload.interactive;
  if (!isRecord(interactive)) return { kind: null, options: [] };

  const kind =
    interactive.kind === 'buttons' ||
    interactive.kind === 'list' ||
    interactive.kind === 'cta_url' ||
    interactive.kind === 'flow'
      ? interactive.kind
      : null;

  if (!Array.isArray(interactive.options)) return { kind, options: [] };

  const options = interactive.options.flatMap((option) => {
    if (!isRecord(option)) return [];
    const id = asString(option.id);
    const title = asString(option.title);
    const value = asString(option.value) ?? title;
    if (!id || !title || !value) return [];
    return [{ id, title, value, description: asString(option.description) }];
  });

  return { kind, options };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
