import { z } from 'zod';
import type { ChatMessage } from '../llm/model.service';

/**
 * An LLM grader for replies. It compares a reply with the hotel's
 * material and, when there is one, with what staff actually answered.
 * The replay tool uses it, and ReplyJudgeService grades a sample of live replies
 * after they are sent. It never delays or changes a guest's reply.
 */

/** Must stay the first line of the system prompt (the fake model keys on it). */
export const JUDGE_MARKER = 'REPLY JUDGE';

export const judgeSchema = z.object({
  /** 1 when the reply agrees with the staff answer, 0 when it contradicts it, null without one. */
  correct: z.union([z.literal(0), z.literal(1)]).nullable(),
  /** 1 when every fact in the reply is in the material. */
  grounded: z.union([z.literal(0), z.literal(1)]),
  helpful: z.number().int().min(1).max(5),
  note: z.string().max(300).nullish(),
});

export type JudgeVerdict = z.infer<typeof judgeSchema>;

export function buildJudgePrompt(input: {
  message: string;
  reply: string;
  context: string;
  staffReply: string | null;
}): { system: string; messages: ChatMessage[] } {
  const system = [
    JUDGE_MARKER,
    "You grade a hotel assistant's reply to a guest. You do not write replies.",
    '',
    'SCORES',
    '- "correct": compare with STAFF ANSWER. 1 if the reply gives the same facts or a compatible answer, 0 if it contradicts it or misses what staff answered. null if there is no staff answer.',
    '- "grounded": 1 if every factual claim in the reply (times, prices, policies, amenities) is in MATERIAL; 0 otherwise. Saying the team will confirm is grounded.',
    '- "helpful": 1 (useless or wrong) to 5 (answers the guest fully, briefly, in their language). A handoff with no answer when MATERIAL had the answer is at most 2.',
    '- "note": one short sentence on the main problem, or null.',
    '',
    'OUTPUT',
    'Exactly one JSON object: {"correct": 0 | 1 | null, "grounded": 0 | 1, "helpful": 1-5, "note": "..." | null}',
    '',
    'MATERIAL',
    input.context.trim() || '(none)',
  ].join('\n');

  const user = [
    `GUEST: ${input.message}`,
    `REPLY: ${input.reply}`,
    `STAFF ANSWER: ${input.staffReply ?? '(none)'}`,
  ].join('\n');
  return { system, messages: [{ role: 'user', content: user }] };
}
