import type { ReplyDecision } from '../reply.schema';
import type { AgentId } from './types';

/**
 * Folds a secondary specialist's answer into the primary's, without another
 * model call.
 *
 * The primary owns the conversation: its intent, its question, its buttons.
 * The secondary only adds sentences, and only when they fit the channel's
 * length budget. Anything that matters for safety (a handoff) or for sales (the
 * stay details) is kept from whichever agent produced it.
 */

export const MAX_REPLY_CHARS = 1_200;

export interface AgentAnswer {
  agent: AgentId;
  decision: ReplyDecision;
}

export interface MergeResult {
  decision: ReplyDecision;
  /** False when the secondary text was dropped (too long, duplicate, empty). */
  secondaryUsed: boolean;
}

export function mergeDecisions(
  primary: AgentAnswer,
  secondary: AgentAnswer | null,
  options: { maxReplyChars?: number | null } = {},
): MergeResult {
  if (!secondary) return { decision: primary.decision, secondaryUsed: false };

  const limit = Math.min(options.maxReplyChars ?? MAX_REPLY_CHARS, MAX_REPLY_CHARS);
  const first = primary.decision.reply.trim();
  const extra = secondary.decision.reply.trim();
  const duplicate = !extra || normalise(first).includes(normalise(extra));
  const combined = joinReplies(first, extra);
  const secondaryUsed = !duplicate && combined.length <= limit;

  const bookingFrom =
    secondary.agent === 'booking' && primary.agent !== 'booking' ? secondary : primary;

  const decision: ReplyDecision = {
    ...primary.decision,
    reply: secondaryUsed ? combined : first,
    confidence: secondaryUsed
      ? Math.min(primary.decision.confidence, secondary.decision.confidence)
      : primary.decision.confidence,
    needsHuman: primary.decision.needsHuman || secondary.decision.needsHuman,
    handoffReason:
      primary.decision.handoffReason ??
      (secondary.decision.needsHuman ? (secondary.decision.handoffReason ?? null) : null),
    booking: bookingFrom.decision.booking ?? primary.decision.booking ?? null,
  };

  return { decision, secondaryUsed };
}

/**
 * Keeps the primary's closing question last: "Breakfast is 7 to 10:30.
 * How many adults?" reads better than a question buried mid-message.
 */
export function joinReplies(first: string, extra: string): string {
  if (!extra) return first;
  const match = /^(.*?[.!?।])\s+([^.!?।]*\?)$/s.exec(first);
  if (match) return `${match[1]} ${extra} ${match[2]}`.trim();
  return `${first} ${extra}`.trim();
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}
