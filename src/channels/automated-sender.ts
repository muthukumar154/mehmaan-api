/**
 * Is this chat with another bot? Two assistants that greet each other can go
 * on for ever, each reply costing a model call. People write short messages;
 * bots send whole sentences, quickly and without end. Limits are set high
 * enough that a busy customer should not reach them, and reaching one only
 * hands the chat to staff. Pure.
 */

const MINUTE_MS = 60_000;
export const LOOK_BACK_MS = 60 * MINUTE_MS;
/** Enough rows to hold every limit below, with the replies in between. */
export const LOOK_BACK_ROWS = 120;

const LONG_TEXT = 40;
/** The same long text, word for word, within the hour. */
const SAME_TEXT = 3;
const LONG_IN_TEN_MINUTES = 8;
const LONG_IN_HOUR = 15;
const ANY_IN_HOUR = 40;

export interface ChatRow {
  direction: string;
  text: string | null;
  createdAt: Date;
  payload?: unknown;
}

/** `rows` include the message that just came in, in any order. */
export function looksAutomated(
  rows: ChatRow[],
  now: Date,
  /** When staff handed the chat back (ms): what came before no longer counts. */
  restartedAt = 0,
): boolean {
  const since = Math.max(now.getTime() - LOOK_BACK_MS, restartedAt);
  const received = rows.filter(
    (row) =>
      row.direction === 'inbound' && row.createdAt.getTime() > since && !tappedOrForm(row.payload),
  );
  if (received.length >= ANY_IN_HOUR) return true;

  const long = received.filter((row) => (row.text ?? '').trim().length >= LONG_TEXT);
  if (long.length >= LONG_IN_HOUR) return true;
  const tenMinutesAgo = now.getTime() - 10 * MINUTE_MS;
  if (long.filter((row) => row.createdAt.getTime() > tenMinutesAgo).length >= LONG_IN_TEN_MINUTES) {
    return true;
  }

  const times = new Map<string, number>();
  for (const row of long) {
    const text = (row.text ?? '').trim().toLowerCase();
    const count = (times.get(text) ?? 0) + 1;
    if (count >= SAME_TEXT) return true;
    times.set(text, count);
  }
  return false;
}

/** Buttons and the booking form are used by people. */
function tappedOrForm(payload: unknown): boolean {
  const data = payload as { choice?: unknown; form?: unknown } | null | undefined;
  return Boolean(data?.choice ?? data?.form);
}
