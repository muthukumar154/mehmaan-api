import type { Hotel } from '../../generated/prisma-mongo';
import { AGENT_IDS, type AgentId } from './types';

/**
 * A hotel's agent settings, resolved and clamped.
 *
 * Stored values are optional and may come from an older admin build or a
 * manual edit, so nothing is trusted raw: every number is clamped to a safe
 * range and the two agents the system depends on cannot be switched off.
 */

export const MODEL_CALLS = { min: 2, max: 4, default: 3 } as const;
export const CONFIDENCE_FLOOR = { min: 0.1, max: 0.9, default: 0.5 } as const;
export const SPECIALIST_TOKENS = { min: 100, max: 1_000 } as const;
export const MAX_INSTRUCTIONS_CHARS = 1_000;

/** Info is the fallback for every route; Escalation is the safety path. */
export const LOCKED_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(['info', 'escalation']);

export const DEFAULT_TOKENS: Record<AgentId, number> = {
  info: 600,
  booking: 700,
  escalation: 400,
  smalltalk: 250,
};

export interface ResolvedSpecialist {
  enabled: boolean;
  locked: boolean;
  instructions: string | null;
  maxTokens: number;
}

export interface ResolvedAgentConfig {
  orchestrator: boolean;
  maxModelCalls: number;
  confidenceFloor: number;
  /** Run the grounding verifier on Info answers when the budget allows. */
  verifyAnswers: boolean;
  specialists: Record<AgentId, ResolvedSpecialist>;
}

export function resolveAgentConfig(hotel: Pick<Hotel, 'agent'>): ResolvedAgentConfig {
  const agent = hotel.agent;
  const specialists = Object.fromEntries(
    AGENT_IDS.map((id) => {
      const stored = agent?.specialists?.[id];
      const locked = LOCKED_AGENTS.has(id);
      const instructions = stored?.instructions?.trim().slice(0, MAX_INSTRUCTIONS_CHARS) || null;
      return [
        id,
        {
          enabled: locked ? true : stored?.enabled !== false,
          locked,
          instructions,
          maxTokens: clamp(
            stored?.maxTokens ?? DEFAULT_TOKENS[id],
            SPECIALIST_TOKENS.min,
            SPECIALIST_TOKENS.max,
            DEFAULT_TOKENS[id],
          ),
        },
      ];
    }),
  ) as Record<AgentId, ResolvedSpecialist>;

  return {
    orchestrator: agent?.orchestrator === true,
    maxModelCalls: Math.round(
      clamp(agent?.maxModelCalls, MODEL_CALLS.min, MODEL_CALLS.max, MODEL_CALLS.default),
    ),
    confidenceFloor: clamp(
      agent?.confidenceFloor,
      CONFIDENCE_FLOOR.min,
      CONFIDENCE_FLOOR.max,
      CONFIDENCE_FLOOR.default,
    ),
    verifyAnswers: agent?.verifyAnswers !== false,
    specialists,
  };
}

/** The agent that actually answers when a route names a disabled one. */
export function effectiveAgent(agent: AgentId, config: ResolvedAgentConfig): AgentId {
  return config.specialists[agent].enabled ? agent : 'info';
}

function clamp(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
