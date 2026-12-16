import type { ZodType } from 'zod';
import type { StaySlots } from '../../booking/stay';
import type { StayQuote } from '../../booking/quote.service';
import type { ChatMessage } from '../../llm/model.service';
import type { PromptHotel, PromptTurn } from '../prompt-parts';
import type { ReplyDecision } from '../reply.schema';

/** The specialist agents a turn can be routed to. */
export const AGENT_IDS = ['info', 'booking', 'escalation', 'smalltalk'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export interface Route {
  primary: AgentId;
  /** A second agent for a mixed message; it answers only its own part. */
  secondary: AgentId | null;
  /** How the route was decided, for the payload and traces. */
  source: 'rules' | 'sticky' | 'classifier' | 'classifier_failed' | 'guard';
  reason: string;
}

/** What a specialist knows about the conversation's existing enquiry. */
export interface InquirySummary {
  status: string;
  stay: StaySlots;
  roomName: string | null;
}

export interface SpecialistContext {
  hotel: PromptHotel;
  /** Rendered retrieval context (notices + excerpts), shared by all agents. */
  context: string;
  history: PromptTurn[];
  message: string;
  locale?: string | null;
  guestName?: string | null;
  now: Date;
  stay?: StaySlots | null;
  maxReplyChars?: number | null;
  supportsInteractive: boolean;
  inquiry: InquirySummary | null;
  quote: StayQuote | null;
  /**
   * `primary` writes the reply. `secondary` answers only its own part of a
   * mixed message, briefly, to be appended to the primary's reply.
   */
  mode: 'primary' | 'secondary';
  /** The other agent in a mixed turn, so each knows what not to answer. */
  partner: AgentId | null;
  /** Hotel-specific guidance from the admin console, already trimmed. */
  instructions?: string | null;
}

export interface SpecialistPrompt {
  system: string;
  messages: ChatMessage[];
}

export interface Specialist<T extends ReplyDecision = ReplyDecision> {
  id: AgentId;
  schema: ZodType<T>;
  maxTokens: number;
  build(context: SpecialistContext): SpecialistPrompt;
}

/** One model call (or tool lookup) made while orchestrating a turn. */
export interface OrchestratorStep {
  name: string;
  ms: number;
  ok: boolean;
  provider?: string;
  model?: string;
  repaired?: boolean;
  error?: string;
}
