import { z } from 'zod';
import type { ChatMessage } from '../../llm/model.service';

/**
 * Second look at a knowledge answer: is every factual claim in the Info
 * agent's reply supported by the hotel material it was given?
 *
 * One model call, and only when it can matter. A reply with no numbers, times
 * or prices that mostly reuses the material's own words is skipped, because
 * that is where a model is least likely to invent. When a claim is not
 * supported, the verifier rewrites the reply without it, in the guest's
 * language, and the turn becomes a knowledge gap for the hotel to fill.
 */

/** Must stay the first line of the system prompt (the fake model keys on it). */
export const VERIFIER_MARKER = 'GROUNDING VERIFIER';

export const verifierSchema = z.object({
  unsupported: z.array(z.string().max(300)).max(10),
  revisedReply: z.string().max(1_200).nullable(),
});

export type VerifierVerdict = z.infer<typeof verifierSchema>;

/** Share of the reply's content words that must appear in the material to skip. */
const SKIP_OVERLAP = 0.6;

/**
 * True when verification would add cost without adding safety: no digits,
 * times or currency, and the reply mostly reuses the material's wording.
 */
export function canSkipVerification(reply: string, context: string): boolean {
  if (/\d|₹|\$|€|£|\brs\.?\b|\binr\b/i.test(reply)) return false;
  const words = contentWords(reply);
  if (words.length === 0) return true;
  const material = new Set(contentWords(context));
  const shared = words.filter((word) => material.has(word)).length;
  return shared / words.length >= SKIP_OVERLAP;
}

export function buildVerifierPrompt(input: { reply: string; context: string }): {
  system: string;
  messages: ChatMessage[];
} {
  const system = [
    VERIFIER_MARKER,
    "You check a hotel assistant's reply against the hotel's own material. You do not chat with the guest.",
    '',
    'TASK',
    '1. List every factual claim in the REPLY that the MATERIAL does not support: times, prices, distances, policies, amenities, names, availability, promises. Rephrasings of supported facts are fine.',
    '2. Greetings, offers to help, and "the team will confirm" are not claims.',
    '3. If every claim is supported, return "unsupported": [] and "revisedReply": null.',
    '4. Otherwise write "revisedReply": the same reply in the same language and script, with the unsupported claims removed and one short sentence saying the hotel team will confirm that detail. Add nothing new.',
    '',
    'OUTPUT',
    'Exactly one JSON object: {"unsupported": ["..."], "revisedReply": "..." | null}',
    '',
    'MATERIAL',
    input.context.trim() || '(none)',
  ].join('\n');

  return { system, messages: [{ role: 'user', content: `REPLY:\n${input.reply.trim()}` }] };
}

function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter((word) => !STOP.has(word));
}

const STOP = new Set([
  'that',
  'this',
  'with',
  'from',
  'your',
  'have',
  'will',
  'would',
  'could',
  'there',
  'their',
  'they',
  'what',
  'when',
  'which',
  'also',
  'about',
  'please',
  'happy',
  'help',
  'thank',
  'thanks',
  'hello',
  'welcome',
  'here',
  'just',
  'like',
  'more',
  'some',
  'into',
  'only',
  'very',
  'ours',
  'hotel',
  'stay',
  'guest',
  'guests',
]);
