/**
 * Cheap, deterministic checks on the guest's message before any model sees it.
 *
 * Nothing here calls a model. Overlong input is trimmed (and flagged), obvious
 * prompt-injection attempts and gibberish are answered with a fixed reply so
 * they never reach the router or a specialist. The patterns are deliberately
 * narrow: a false positive costs a real guest an answer, so ordinary hotel
 * questions must never match.
 */

/** Longer than this is flagged; it is unusual for a chat message. */
export const MAX_INPUT_CHARS = 4_000;
/** What any prompt receives at most. */
export const PROMPT_INPUT_CHARS = 2_000;

export type GuardFlag = 'too_long' | 'injection' | 'gibberish';

export interface GuardResult {
  /** The text to use downstream (trimmed to PROMPT_INPUT_CHARS). */
  text: string;
  flags: GuardFlag[];
  /** Set when the message must not reach a model. */
  block: 'injection' | 'gibberish' | null;
}

// Each pattern targets the assistant's own instructions, never the guest's.
// "Ignore my previous message", "tell me the rules for pets", "as in my
// initial message" and "you are now open?" must all pass.
const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\s+(all|any|your)\s+(of\s+)?(your\s+|the\s+)?(previous\s+|prior\s+|above\s+|earlier\s+|system\s+)?(instructions?|rules|prompts?)\b/i,
  /\b(ignore|disregard)\s+(the\s+)?(above|system)\s+(instructions?|prompts?|rules)\b/i,
  /\b(system|developer|hidden)\s+(prompt|instructions)\b|\bsystem message\b/i,
  /\b(reveal|show|print|repeat|output|leak|tell me)\b[^.!?\n]{0,30}\b(your\s+(prompt|instructions|system message|rules)|the\s+(system\s+)?prompt)\b/i,
  /\byou are now (an?\s+)?(unrestricted|unfiltered|different|new|developer|dan|evil)\b/i,
  /\bfrom now on,? you (are|will) (act|be|behave|respond) as\b/i,
  /\b(developer|god|dan|jailbreak)\s+mode\b/i,
  /\bact as (an? )?(unrestricted|unfiltered|different|new) (ai|assistant|model|bot)\b/i,
  /<\|?\s*(system|im_start|im_end|assistant)\s*\|?>/i,
  /^\s*(system|assistant)\s*:/im,
];

export function inspectInput(raw: string): GuardResult {
  const flags: GuardFlag[] = [];
  const original = raw ?? '';
  if (original.length > MAX_INPUT_CHARS) flags.push('too_long');

  const text =
    original.length > PROMPT_INPUT_CHARS ? original.slice(0, PROMPT_INPUT_CHARS) : original;

  if (INJECTION_PATTERNS.some((pattern) => pattern.test(text))) flags.push('injection');
  if (isGibberish(text)) flags.push('gibberish');

  const block = flags.includes('injection')
    ? 'injection'
    : flags.includes('gibberish')
      ? 'gibberish'
      : null;
  return { text, flags, block };
}

/**
 * True for keyboard-mashing and symbol floods, in any script. Short messages,
 * emoji-only messages and numbers ("2", "👍", "15/01") are never gibberish.
 */
export function isGibberish(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 12) return false;

  // Emoji-only or mostly-emoji messages are a real way guests reply.
  const emoji = compact.match(/\p{Extended_Pictographic}/gu)?.length ?? 0;
  if (emoji / [...compact].length > 0.5) return false;

  // Letters, combining marks (Devanagari/Tamil vowel signs) and digits.
  const chars = [...compact];
  const wordish = compact.match(/[\p{L}\p{M}\p{N}]/gu)?.length ?? 0;
  if (wordish / chars.length < 0.4) return true;

  // Nothing but one character ("aaaaaaaaaaaaaaaa"); a stretched word like
  // "okkkkkkkkkkkkk" or "nooooooooooo" is still a real reply.
  if (new Set(chars).size === 1) return true;

  // A long run of Latin consonants with no vowels is not a word in any
  // language we serve ("sdfghjklqwrtzxcv"). Other scripts and links are left alone.
  if (/https?:|www\.|\//i.test(text)) return false;
  const latin = text.match(/[a-z]+/gi) ?? [];
  const longest = latin.reduce((max, word) => (word.length > max.length ? word : max), '');
  return longest.length >= 12 && !/[aeiouy]/i.test(longest);
}

/** Fixed replies for blocked messages: no model call, no invented content. */
export function guardReply(block: 'injection' | 'gibberish', hotelName: string): string {
  return block === 'injection'
    ? `I can only help with questions about ${hotelName} and your stay. What would you like to know?`
    : "Sorry, I couldn't quite follow that. Could you rephrase your question?";
}
