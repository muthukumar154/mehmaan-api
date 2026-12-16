/**
 * Follow-up aware retrieval, without a model call.
 *
 * "kitna hai?", "and the timings?" or "is it free?" carry no topic of their
 * own, so searching the knowledge base with them alone finds nothing useful.
 * When a message looks like a follow-up, the search query borrows the topic
 * from the previous guest message and the start of the last agent reply. The
 * prompt is untouched: the model still sees exactly what the guest wrote.
 *
 * Every other message is searched unchanged, so ordinary turns retrieve
 * exactly as before.
 */

export interface HistoryTurn {
  role: string;
  text?: string | null;
  createdAt?: Date | string | null;
}

export interface RetrievalQuery {
  query: string;
  followUp: boolean;
  /** Why the message counted as a follow-up: short, continuation or reference. */
  reason: 'short' | 'continuation' | 'reference' | null;
}

/** An older previous question is a new conversation, not a follow-up. */
const FOLLOW_UP_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_QUERY_CHARS = 400;
const MAX_AGENT_SNIPPET = 160;
/** A message this long names its own topic. */
const SELF_CONTAINED_WORDS = 8;

/** Kill switch: FOLLOW_UP_RETRIEVAL=false restores raw-message search. */
export function followUpRetrievalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOLLOW_UP_RETRIEVAL?.trim().toLowerCase() !== 'false';
}

export function retrievalQuery(
  message: string,
  history: HistoryTurn[],
  now: Date = new Date(),
): RetrievalQuery {
  const text = message.trim();
  const plain: RetrievalQuery = { query: text, followUp: false, reason: null };

  const previousGuest = lastTurn(history, 'guest');
  if (!previousGuest?.text?.trim()) return plain;
  const askedAt = toTime(previousGuest.createdAt);
  if (askedAt !== null && now.getTime() - askedAt > FOLLOW_UP_WINDOW_MS) return plain;

  const reason = followUpReason(text);
  if (!reason) return plain;

  const agent = lastTurn(history, 'agent') ?? lastTurn(history, 'staff');
  const parts = [text, previousGuest.text.trim(), firstSentence(agent?.text ?? '')].filter(Boolean);
  return { query: clip(parts.join(' \n'), MAX_QUERY_CHARS), followUp: true, reason };
}

/** Null when the message stands on its own. Exported for the eval. */
export function followUpReason(message: string): RetrievalQuery['reason'] {
  const lower = message.toLowerCase().trim();
  if (!lower) return null;
  const words = lower.match(/[\p{L}\p{N}']+/gu) ?? [];
  if (!words.length) return null;
  if (GREETING.test(lower)) return null;

  const content = words.filter((word) => !STOP.has(word) && word.length > 1);
  if (content.length >= SELF_CONTAINED_WORDS) return null;

  if (CONTINUATION.test(lower)) return 'continuation';
  // No topic word at all: "how much?", "timings?", "kitna hai", "is it free?".
  if (content.length === 0) return 'short';
  // A pointer back with little of its own: "is it included?", "is that room big?".
  if (words.some((word) => REFERENCES.has(word)) && content.length <= 2) return 'reference';
  return null;
}

function lastTurn(history: HistoryTurn[], role: string): HistoryTurn | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const turn = history[index];
    if (turn.role === role && turn.text?.trim()) return turn;
  }
  return undefined;
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const end = trimmed.search(/[.!?।](\s|$)/u);
  return clip(end >= 0 ? trimmed.slice(0, end + 1) : trimmed, MAX_AGENT_SNIPPET);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

function toTime(value: HistoryTurn['createdAt']): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

const GREETING =
  /^(hi+|hello+|hey+|namaste|namaskar|good (morning|afternoon|evening|night)|thanks?( you)?|thank u|ok(ay)?|bye|shukriya|dhanyavaad)\b[\s!.,]*$/i;

const CONTINUATION =
  /^(and|also|or|then|plus|what about|how about|and what about|aur|toh|to phir|phir)\b/i;

/** Pronouns that point back at an earlier topic (English and Hinglish). */
const REFERENCES = new Set([
  'it',
  'its',
  "it's",
  'that',
  'this',
  'these',
  'those',
  'there',
  'same',
  'one',
  'iska',
  'uska',
  'iske',
  'uske',
  'woh',
  'wo',
  'ye',
  'yeh',
  'vaha',
  'wahan',
]);

/** Words that carry no topic: question words, fillers, pronouns, Hinglish glue. */
const STOP = new Set([
  ...REFERENCES,
  'a',
  'an',
  'the',
  'is',
  'are',
  'was',
  'be',
  'do',
  'does',
  'did',
  'can',
  'could',
  'will',
  'would',
  'i',
  'we',
  'you',
  'me',
  'my',
  'our',
  'your',
  'he',
  'she',
  'they',
  'them',
  'to',
  'of',
  'for',
  'in',
  'on',
  'at',
  'with',
  'and',
  'or',
  'also',
  'then',
  'what',
  'when',
  'where',
  'which',
  'who',
  'how',
  'why',
  'much',
  'many',
  'about',
  'please',
  'pls',
  'ok',
  'okay',
  'so',
  'any',
  'have',
  'has',
  'get',
  'tell',
  'free',
  'available',
  'cost',
  'costs',
  'price',
  'charge',
  'charges',
  'timing',
  'timings',
  'time',
  'open',
  'kitna',
  'kitne',
  'kitni',
  'kab',
  'kaha',
  'kahan',
  'kya',
  'kaise',
  'hai',
  'hain',
  'ho',
  'ka',
  'ki',
  'ke',
  'ko',
  'se',
  'me',
  'mein',
  'aur',
  'bhi',
  'toh',
  'to',
  'na',
  'nahi',
  'milega',
  'milegi',
  'chahiye',
  'paisa',
  'paise',
  'rate',
]);
