import { z } from 'zod';
import { REPLY_INTENTS } from '../common/intents';

/**
 * The reply contract. One object per turn: guest-facing text plus the small
 * amount of routing state the rest of the system needs. Kept deliberately
 * small — anything the prompt could express in prose but the code must branch on
 * belongs here.
 */

export const replyDecisionSchema = z.object({
  reply: z.string().trim().min(1).max(1_200),
  intent: z.enum(REPLY_INTENTS),
  confidence: z.number().min(0).max(1),
  needsHuman: z.boolean().default(false),
  handoffReason: z.string().trim().max(300).nullish(),
  askedQuestion: z.string().trim().max(300).nullish(),
});

export type ReplyDecision = z.infer<typeof replyDecisionSchema>;

export const chatBodySchema = z.object({
  message: z.string().trim().min(1, 'Write a message.').max(2_000),
  sessionId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,64}$/, 'sessionId must be 8–64 letters, digits, dash or underscore.')
    .optional(),
  locale: z.enum(['en', 'hi', 'hinglish']).optional(),
  clientMessageId: z.string().trim().min(1).max(100).optional(),
});

export type ChatBody = z.infer<typeof chatBodySchema>;
