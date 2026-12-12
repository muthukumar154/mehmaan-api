import { replyDecisionSchema } from '../../reply.schema';
import type { Specialist } from '../types';
import { assemble } from './common';

/**
 * Greetings, thanks, goodbyes and off-topic chat. Small prompt, small budget:
 * the guest gets a warm line and a nudge back to what the hotel can help with.
 */
export const smalltalkSpecialist: Specialist = {
  id: 'smalltalk',
  schema: replyDecisionSchema,
  maxTokens: 250,
  build(context) {
    const persona = context.hotel.persona;
    return assemble(context, {
      role: 'the front-desk assistant',
      allowInteractive: false,
      rules: [
        `If the guest greets you, greet them back${
          persona.greeting ? ` (the hotel's greeting is "${persona.greeting}")` : ''
        } and ask how you can help with their stay.`,
        'If they thank you or say goodbye, reply warmly in one sentence.',
        'If they ask about something unrelated to the hotel, say politely that you can only help with the hotel and their stay. Do not answer general-knowledge questions.',
        'Never state hotel facts here unless they appear in the material below.',
        'Use intent "smalltalk", confidence high, needsHuman false, and leave "booking" null.',
      ],
    });
  },
};
