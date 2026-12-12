import type { ReplyDecision } from '../../reply.schema';
import type { AgentId, Specialist } from '../types';
import { bookingSpecialist } from './booking';
import { escalationSpecialist } from './escalation';
import { infoSpecialist } from './info';
import { smalltalkSpecialist } from './smalltalk';

export const SPECIALISTS: Record<AgentId, Specialist<ReplyDecision>> = {
  info: infoSpecialist,
  booking: bookingSpecialist,
  escalation: escalationSpecialist,
  smalltalk: smalltalkSpecialist,
};

export { bookingDecisionSchema, type BookingDecision } from './booking';
