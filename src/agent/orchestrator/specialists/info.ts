import {
  GROUNDING_RULE,
  NO_INVENTION_RULE,
  ONE_QUESTION_RULE,
  pricesRule,
} from '../../prompt-parts';
import { replyDecisionSchema } from '../../reply.schema';
import type { Specialist } from '../types';
import { assemble } from './common';

/**
 * Hotel facts: rooms, dining, amenities, policies, location. The strictest
 * grounding of all the agents. It may suggest one relevant extra, but only one
 * that the hotel's own material describes.
 */
export const infoSpecialist: Specialist = {
  id: 'info',
  schema: replyDecisionSchema,
  maxTokens: 600,
  build(context) {
    return assemble(context, {
      role: 'the front-desk concierge',
      rules: [
        GROUNDING_RULE,
        'If the answer is not in the provided material, say you will confirm with the hotel team. Set needsHuman only when a person genuinely has to answer, and use intent "other" if no category fits.',
        NO_INVENTION_RULE,
        pricesRule(context.hotel.provider.showPrices),
        'Set intent to the closest of rooms, rates, dining, amenities, policy or location.',
        context.mode === 'primary' ? ONE_QUESTION_RULE : null,
        'Leave "booking" null unless the guest stated stay details; copy only what they said.',
      ],
      sections:
        context.mode === 'primary'
          ? [
              '',
              'SUGGESTIONS',
              '- When the material describes a relevant upgrade, package, dining option or experience that fits what the guest asked, you may add one sentence suggesting it.',
              '- Suggest only what the material names, never invent an offer, and never suggest anything when the guest is unhappy or the answer is a refusal.',
            ]
          : [],
    });
  },
};
