import { z } from 'zod';
import { isGreeting, type ReplyIntent } from '../../common/intents';
import type { ChatMessage } from '../../llm/model.service';
import { AGENT_IDS, type AgentId, type Route } from './types';

/**
 * Deciding which specialist answers a turn.
 *
 * Rules come first because they are free, instant and predictable. They also
 * know things a classifier cannot see cheaply, like a booking already in
 * progress. The LLM classifier is only consulted when the rules find nothing
 * to go on, and its answer is checked against the same agent list.
 *
 * Everything in this file is pure so the routing table can be evaluated
 * without a model.
 */

export interface RouteInput {
  message: string;
  /** Conversation stage and pending fields from the stored context. */
  stage?: string | null;
  pendingFields?: string[] | null;
  /** True when the conversation has an open (or quoted) enquiry. */
  hasOpenInquiry?: boolean;
}

/** Signals per agent. Order inside the list does not matter; priority does. */
const COMPLAINT =
  /\b(complaint|complain|refund|angry|unacceptable|worst|terrible|disgusting|dirty|rude|sue|legal|lawyer|consumer court|bekar|bakwas)\b/i;
const HUMAN_REQUEST =
  /\b(human|real person|someone from|talk to (?:a |the )?(?:manager|staff|person|someone)|speak to (?:a |the )?(?:manager|staff|person|someone)|call me|manager)\b|baat kar(?:ni|na|wa)/i;
const BOOKING =
  /\b(book|booking|reserve|reservation|availability|available|vacancy|chahiye|check-?in on|staying|stay for|nights?|adults?|guests?|people|log|pax|my dates|those dates|these dates)\b/i;
const DATE =
  /\b(\d{1,2}(?:st|nd|rd|th)?\s*(?:-|–|to|se|till|until)?\s*\d{0,2}(?:st|nd|rd|th)?\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}|\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?|tomorrow|tonight|this weekend|next week|kal|parso)\b/i;
const CANCEL_OR_CHANGE =
  /\b(cancel|cancellation of my|change (?:my |the )?(?:dates?|booking|enquiry|inquiry)|modify|reschedule|postpone|instead of)\b/i;
const RATES = /\b(price|prices|rate|rates|cost|tariff|how much|kitna|per night)\b/i;
const INFO =
  /\b(breakfast|dinner|lunch|restaurant|menu|food|bar|dining|pool|gym|wifi|wi-fi|spa|parking|laundry|amenit(?:y|ies)|pet|pets|dog|cat|smok\w*|policy|visa|id proof|airport|taxi|cab|station|distance|near|directions?|transfer|pickup|address|location|check-?in time|check-?out time|room|rooms|suite|bed|balcony|view|family|included|include)\b/i;

/** Short replies during booking: "2", "2 adults", "yes", "12 Jan", "do log". */
const SHORT_BOOKING_REPLY = 40;

export function routeTurn(input: RouteInput): Route & { confident: boolean } {
  const text = input.message.trim();

  // 1. A person has to deal with this. Nothing else is answered alongside it,
  //    because a cheerful FAQ sentence under an apology reads badly.
  if (COMPLAINT.test(text) || HUMAN_REQUEST.test(text)) {
    return rule('escalation', null, COMPLAINT.test(text) ? 'complaint' : 'human_request');
  }

  if (isGreeting(text)) return rule('smalltalk', null, 'greeting');

  const booking =
    BOOKING.test(text) ||
    DATE.test(text) ||
    (input.hasOpenInquiry === true && CANCEL_OR_CHANGE.test(text));
  const rates = RATES.test(text);
  const info = INFO.test(text);
  const inBooking =
    input.stage === 'booking' && Boolean(input.pendingFields?.length) && !info && !rates;

  // 2. Sticky booking: mid-collection, a short answer belongs to the booking.
  if (inBooking && (booking || text.length <= SHORT_BOOKING_REPLY)) {
    return { ...rule('booking', null, 'booking_in_progress'), source: 'sticky' };
  }

  // 3. Booking plus an unrelated question: booking leads, info answers its part.
  //    A rate question belongs to booking, which holds any live quote.
  if (booking) {
    // "Room for 12-14 Jan" mentions a room, but that is the booking itself.
    const infoBeyondRooms = info && INFO.test(text.replace(/\b(rooms?|suite|family)\b/gi, ''));
    return rule('booking', infoBeyondRooms ? 'info' : null, 'booking_signal');
  }
  if (rates) return rule(input.hasOpenInquiry ? 'booking' : 'info', null, 'rates');
  // "Which rooms do you have?" with an enquiry open is about availability,
  // which booking answers from the live quote.
  if (
    input.hasOpenInquiry &&
    /\b(rooms?|suites?)\b/i.test(text) &&
    !INFO.test(text.replace(/\b(rooms?|suites?|family)\b/gi, ''))
  ) {
    return rule('booking', null, 'rooms_with_enquiry');
  }
  if (info) return rule('info', null, 'info_signal');

  // 4. Nothing matched: let the classifier decide.
  return {
    primary: 'info',
    secondary: null,
    source: 'rules',
    reason: 'no_signal',
    confident: false,
  };
}

function rule(
  primary: AgentId,
  secondary: AgentId | null,
  reason: string,
): Route & { confident: boolean } {
  return { primary, secondary, source: 'rules', reason, confident: true };
}

/** Maps a reply intent onto the agent that owns it. */
export function agentForIntent(intent: ReplyIntent): AgentId {
  switch (intent) {
    case 'complaint':
      return 'escalation';
    case 'booking':
      return 'booking';
    case 'smalltalk':
      return 'smalltalk';
    default:
      return 'info';
  }
}

// ── LLM classifier, used only when the rules are not confident ──────────────

export const ROUTER_MARKER = 'ROUTER CLASSIFIER';

export const classifierSchema = z.object({
  primary: z.enum(AGENT_IDS),
  secondary: z.enum(AGENT_IDS).nullish(),
  reason: z.string().trim().max(120).nullish(),
});

export type ClassifierDecision = z.infer<typeof classifierSchema>;

export function buildClassifierPrompt(input: {
  hotelName: string;
  message: string;
  history: ChatMessage[];
}): { system: string; messages: ChatMessage[] } {
  const system = [
    `${ROUTER_MARKER} for ${input.hotelName}'s guest chat. Do not answer the guest.`,
    'Pick the assistant that should answer the latest guest message:',
    '- "info": questions about the hotel: rooms, dining, amenities, policies, location, prices from hotel material.',
    '- "booking": wanting to stay, dates, guests, rooms, availability, rates for a stay, or changing or cancelling their enquiry.',
    '- "escalation": complaints, refunds, legal issues, anger, or asking for a human.',
    '- "smalltalk": greetings, thanks, goodbyes, or chat that is not about the hotel.',
    'Set "secondary" only when the message clearly asks two different things that need two different assistants; otherwise null.',
    'Messages may be in English, Hindi or Hinglish.',
    'Reply with exactly one JSON object: {"primary": "...", "secondary": null, "reason": "few words"}',
  ].join('\n');

  return {
    system,
    messages: [
      ...input.history.slice(-4),
      { role: 'user', content: input.message.trim().slice(0, 1_200) },
    ],
  };
}

/** Normalises a classifier answer: no duplicate, and escalation never shares. */
export function routeFromClassifier(decision: ClassifierDecision): Route {
  const primary = decision.primary;
  let secondary = decision.secondary ?? null;
  if (secondary === primary || primary === 'escalation' || secondary === 'smalltalk') {
    secondary = null;
  }
  // An escalation suggested as the secondary outranks whatever was primary.
  if (secondary === 'escalation') {
    return {
      primary: 'escalation',
      secondary: null,
      source: 'classifier',
      reason: decision.reason ?? '',
    };
  }
  return { primary, secondary, source: 'classifier', reason: decision.reason ?? '' };
}
