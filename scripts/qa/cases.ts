import { createHash } from 'node:crypto';
import { normalizeQuestion } from '../../src/common/text.util';
import { followUpReason } from '../../src/knowledge/follow-up';

/**
 * Test cases built from real conversations, and the redaction that makes them
 * safe to keep on disk. Pure: the export and replay scripts do the I/O.
 *
 * One case is one agent reply: the guest message it answered, the turns before
 * it, what the bot said, and what staff said afterwards (the human reference
 * answer, when there is one). The JSONL format is plain on purpose so the same
 * file can be replayed against another assistant for a head-to-head.
 */

export type CaseTag =
  | 'handoff'
  | 'knowledge_gap'
  | 'unsupported_claim'
  | 'price_fixed'
  | 'fallback'
  | 'follow_up'
  | 'staff_corrected';

export interface CaseTurn {
  role: 'guest' | 'agent' | 'staff';
  text: string;
  createdAt: string;
}

export interface QaCase {
  id: string;
  hotelSlug: string;
  channel: string;
  createdAt: string;
  history: CaseTurn[];
  message: string;
  botReply: string;
  bot: {
    intent: string | null;
    needsHuman: boolean;
    confidence: number | null;
    route: string | null;
    modelCalls: number | null;
    unsupported: number;
    factCheck: string | null;
    degraded: string[];
  };
  staffReply: string | null;
  tags: CaseTag[];
}

/** The fields of a stored message the case builder needs. */
export interface StoredMessage {
  id: string;
  role: string;
  text?: string | null;
  payload?: unknown;
  createdAt: Date;
}

export const MAX_CASE_HISTORY = 6;
/** A staff message later than this is not an answer to the bot's reply. */
export const STAFF_REFERENCE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Builds the case for `reply` from its conversation (oldest first). Null when
 * the reply has no guest message before it (a proactive or welcome message).
 */
export function buildCase(input: {
  reply: StoredMessage;
  thread: StoredMessage[];
  hotelSlug: string;
  channel: string;
  /** Contact names to redact (the guest's name, username). */
  names: Array<string | null | undefined>;
  /** sha256 of normalised open knowledge-gap questions for the hotel. */
  gapHashes: Set<string>;
}): QaCase | null {
  const { reply, thread } = input;
  const at = thread.findIndex((message) => message.id === reply.id);
  if (at < 0) return null;
  const before = thread.slice(0, at).filter(isTurn);
  const guestAt = findLastIndex(before, (message) => message.role === 'guest');
  if (guestAt < 0) return null;
  const guest = before[guestAt];
  const clean = (text: string | null | undefined) => redact(text ?? '', input.names);

  const history: CaseTurn[] = before
    .slice(Math.max(0, guestAt - MAX_CASE_HISTORY), guestAt)
    .map((message) => ({
      role: message.role as CaseTurn['role'],
      text: clean(message.text),
      createdAt: message.createdAt.toISOString(),
    }));

  const staff = thread
    .slice(at + 1)
    .filter(isTurn)
    .find(
      (message) =>
        message.role === 'staff' &&
        message.createdAt.getTime() - reply.createdAt.getTime() <= STAFF_REFERENCE_WINDOW_MS,
    );
  // Only a staff message before the guest writes again answers this reply.
  const nextGuest = thread.slice(at + 1).find((message) => message.role === 'guest');
  const staffReply =
    staff && (!nextGuest || staff.createdAt <= nextGuest.createdAt) ? clean(staff.text) : null;

  const payload = asRecord(reply.payload);
  const verification = asRecord(payload.verification);
  const factCheck = asRecord(payload.factCheck);
  const route = asRecord(payload.route);
  const bot: QaCase['bot'] = {
    intent: str(payload.intent),
    needsHuman: payload.needsHuman === true,
    confidence: num(payload.confidence),
    route: str(route.primary),
    modelCalls: num(payload.modelCalls),
    unsupported: Array.isArray(verification.unsupported) ? verification.unsupported.length : 0,
    factCheck: str(factCheck.action),
    degraded: Array.isArray(payload.degraded) ? payload.degraded.filter(isString) : [],
  };

  const tags: CaseTag[] = [];
  if (bot.needsHuman) tags.push('handoff');
  if (input.gapHashes.has(gapHash(guest.text ?? ''))) tags.push('knowledge_gap');
  if (bot.unsupported > 0) tags.push('unsupported_claim');
  if (bot.factCheck && bot.factCheck !== 'none') tags.push('price_fixed');
  if (bot.degraded.includes('orchestrator_fallback')) tags.push('fallback');
  if (history.length && followUpReason(guest.text ?? '')) tags.push('follow_up');
  if (staffReply && !bot.needsHuman) tags.push('staff_corrected');

  return {
    id: reply.id,
    hotelSlug: input.hotelSlug,
    channel: input.channel,
    createdAt: reply.createdAt.toISOString(),
    history,
    message: clean(guest.text),
    botReply: clean(reply.text),
    bot,
    staffReply,
    tags,
  };
}

/**
 * Every tagged case (the interesting ones) plus a random share of untagged
 * ones, so the set also shows what already works.
 */
export function selectCases(
  cases: QaCase[],
  options: { sampleRate: number; limit: number; random?: () => number },
): QaCase[] {
  const random = options.random ?? Math.random;
  const tagged = cases.filter((item) => item.tags.length > 0);
  const untagged = cases.filter((item) => item.tags.length === 0 && random() < options.sampleRate);
  return [...tagged, ...untagged].slice(0, options.limit);
}

/** Same hash the inbound service stores on a KnowledgeGap. */
export function gapHash(question: string): string {
  return createHash('sha256').update(normalizeQuestion(question)).digest('hex');
}

/**
 * Removes what identifies a guest: emails, card-like numbers, phone numbers and
 * the contact's own name. Dates, times, prices and room numbers stay.
 */
export function redact(text: string, names: Array<string | null | undefined> = []): string {
  let out = text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<EMAIL>')
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, '<CARD>')
    .replace(/(?<![\w/])\+?\d[\d -]{8,14}\d(?![\w/])/g, (match) =>
      match.replace(/\D/g, '').length >= 10 ? '<PHONE>' : match,
    );
  const tokens = names
    .flatMap((name) => (name ?? '').split(/[\s@._]+/))
    .map((token) => token.trim())
    .filter((token) => token.length >= 3);
  for (const token of new Set(tokens)) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(token)}\\b`, 'giu'), '<NAME>');
  }
  return out;
}

function isTurn(message: StoredMessage): boolean {
  return (
    (message.role === 'guest' || message.role === 'agent' || message.role === 'staff') &&
    Boolean(message.text?.trim())
  );
}

function findLastIndex<T>(items: T[], test: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (test(items[index])) return index;
  return -1;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
