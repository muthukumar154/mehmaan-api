import type { StaySlots } from '../booking/stay';
import type { ChatMessage } from '../llm/model.service';
import {
  bookingSection,
  contextSection,
  GROUNDING_RULE,
  historyMessages,
  hotelLinks,
  identitySection,
  interactiveSection,
  lengthRule,
  linksSection,
  MAX_TURN_CHARS,
  NO_INVENTION_RULE,
  NO_SECRETS_RULE,
  ONE_QUESTION_RULE,
  outputSection,
  pricesRule,
  SECRECY_RULE,
  STYLE_RULE,
  truncate,
  type PromptHotel,
  type PromptTurn,
} from './prompt-parts';

/**
 * Prompt assembly for the guest reply (the single-call, legacy path).
 *
 * Pure and deterministic so it can be evaluated without a model: the same
 * hotel, context and history always produce the same system prompt. Hotel facts
 * arrive as arguments — nothing about a specific property is hardcoded here.
 *
 * The sections live in `prompt-parts.ts`, shared with the orchestrator's
 * specialist agents.
 */

export { MAX_HISTORY_TURNS, normalizeLocale } from './prompt-parts';
export type { PromptHotel, PromptTurn } from './prompt-parts';

export interface ReplyPromptInput {
  hotel: PromptHotel;
  /** Rendered by buildContext: live notices first, then numbered excerpts. */
  context: string;
  history: PromptTurn[];
  message: string;
  locale?: string | null;
  guestName?: string | null;
  now?: Date;
  /** Stay details already collected for this conversation. */
  stay?: StaySlots | null;
  /** Hard length budget for channels with short messages (Instagram DMs). */
  maxReplyChars?: number | null;
  /** True when the channel can render tappable options, CTA links or a Flow. */
  supportsInteractive?: boolean;
}

export interface ReplyPrompt {
  system: string;
  messages: ChatMessage[];
  includedHistory: number;
}

export function buildReplyPrompt(input: ReplyPromptInput): ReplyPrompt {
  const { hotel } = input;
  const now = input.now ?? new Date();
  const links = hotelLinks(hotel);
  const interactive = Boolean(input.supportsInteractive);
  const history = historyMessages(input.history);

  const sections: string[] = [
    ...identitySection({
      hotel,
      role: 'the front-desk sales assistant',
      locale: input.locale,
      guestName: input.guestName,
      now,
    }),
    '',
    'RULES',
    `1. ${GROUNDING_RULE}`,
    '2. If the answer is not in the provided material, say you will confirm with the hotel team. Set needsHuman only when a person genuinely has to answer.',
    `3. ${NO_INVENTION_RULE}`,
    `4. ${pricesRule(hotel.provider.showPrices)}`,
    `5. ${SECRECY_RULE}`,
    `6. ${STYLE_RULE}`,
    ...(input.maxReplyChars ? [`6a. ${lengthRule(input.maxReplyChars)}`] : []),
    `7. ${ONE_QUESTION_RULE}`,
    '8. Complaints, refunds, legal issues, or a request for a human: apologise briefly, set needsHuman true, and give a short handoffReason.',
    `9. ${NO_SECRETS_RULE}`,
    '10. If the guest only greets you, greet them back and ask how you can help.',
    '',
    ...bookingSection({ hotel, stay: input.stay, now }),
    ...linksSection(links),
    ...interactiveSection({ interactive, links }),
    ...outputSection({ interactive }),
    ...contextSection(input.context),
  ];

  const messages: ChatMessage[] = [
    ...history,
    { role: 'user', content: truncate(input.message.trim(), MAX_TURN_CHARS) },
  ];

  return {
    system: sections.join('\n'),
    messages,
    includedHistory: history.length,
  };
}
