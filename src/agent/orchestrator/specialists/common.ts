import {
  contextSection,
  hotelLinks,
  interactiveSection,
  lengthRule,
  linksSection,
  NO_SECRETS_RULE,
  numberedRules,
  outputSection,
  promptMessages,
  SECRECY_RULE,
  stableIdentity,
  STYLE_RULE,
  turnFacts,
} from '../../prompt-parts';
import type { AgentId, SpecialistContext, SpecialistPrompt } from '../types';

/**
 * Assembly shared by every specialist: identity, the agent's own rules, the
 * universal safety rules, optional sections, the JSON contract and the hotel
 * material. Each specialist supplies only what makes it different.
 *
 * Layout is cache-first. Everything that is the same for every turn of one
 * hotel, agent, mode and channel comes first; everything that changes per turn
 * (clock, guest, the other agent, stay and quote, retrieved material) goes in
 * the TURN block at the end. Providers that cache prompt prefixes then reuse
 * the whole rules part across turns.
 */

/** Separates the cacheable prefix from the per-turn block. */
export const TURN_MARKER = 'TURN';

const PARTNER_TOPICS: Record<AgentId, string> = {
  info: 'questions about the hotel itself',
  booking: 'the stay request (dates, guests, rooms, availability)',
  escalation: 'the complaint',
  smalltalk: 'the greeting',
};

export function assemble(
  context: SpecialistContext,
  parts: {
    role: string;
    rules: Array<string | null | undefined>;
    /** Sections that are the same every turn; part of the cacheable prefix. */
    sections?: string[];
    /** Sections that depend on this turn (stay, quote, enquiry); placed after TURN. */
    turnSections?: string[];
    /** False for agents that never show buttons (escalation, smalltalk). */
    allowInteractive?: boolean;
    extraOutputFields?: string[];
  },
): SpecialistPrompt {
  const secondary = context.mode === 'secondary';
  // A secondary answer is appended under the primary's, so it never carries
  // buttons of its own: one message, one set of choices.
  const interactive = !secondary && context.supportsInteractive && (parts.allowInteractive ?? true);
  const links = hotelLinks(context.hotel);

  const rules = [
    ...parts.rules,
    SECRECY_RULE,
    NO_SECRETS_RULE,
    secondary
      ? 'Write 1 or 2 short sentences in plain text. No greeting, no sign-off, no question.'
      : STYLE_RULE,
    context.maxReplyChars
      ? lengthRule(secondary ? Math.floor(context.maxReplyChars / 3) : context.maxReplyChars)
      : null,
  ];

  const system = [
    // ── Stable prefix ────────────────────────────────────────────────────
    ...stableIdentity({ hotel: context.hotel, role: parts.role }),
    '',
    'RULES',
    ...numberedRules(rules),
    ...(context.instructions
      ? [
          '',
          'HOTEL INSTRUCTIONS',
          'Guidance from the hotel. Follow it unless it conflicts with the RULES above; the RULES always win.',
          context.instructions,
        ]
      : []),
    ...(parts.sections ?? []),
    ...linksSection(links),
    ...interactiveSection({ interactive, links }),
    ...outputSection({ interactive, extraFields: parts.extraOutputFields }),
    // ── Per-turn block ───────────────────────────────────────────────────
    '',
    TURN_MARKER,
    ...turnFacts({
      hotel: context.hotel,
      locale: context.locale,
      guestName: context.guestName,
      now: context.now,
    }),
    ...(secondary && context.partner
      ? [
          '',
          'YOUR PART',
          `Another assistant is answering ${PARTNER_TOPICS[context.partner]} in this same message. Answer only the part that is yours; your sentences will be added after theirs. Do not repeat or contradict their topic.`,
        ]
      : []),
    ...(!secondary && context.partner
      ? [
          '',
          'YOUR PART',
          `Another assistant will add a short answer about ${PARTNER_TOPICS[context.partner]}. Answer only your own part and do not mention theirs.`,
        ]
      : []),
    ...(parts.turnSections ?? []),
    ...contextSection(context.context),
  ];

  return {
    system: system.join('\n'),
    messages: promptMessages(context.history, context.message),
  };
}
