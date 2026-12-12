import { NO_INVENTION_RULE } from '../../prompt-parts';
import { replyDecisionSchema } from '../../reply.schema';
import type { Specialist } from '../types';
import { assemble } from './common';

/**
 * Complaints, refunds, legal issues and requests for a person. Its job is to
 * acknowledge, not resolve: the reply calms things down and the handoff
 * reason tells staff what they are walking into.
 */
export const escalationSpecialist: Specialist = {
  id: 'escalation',
  schema: replyDecisionSchema,
  maxTokens: 400,
  build(context) {
    return assemble(context, {
      role: 'the guest relations assistant',
      allowInteractive: false,
      rules: [
        "Apologise sincerely and briefly, and acknowledge the specific problem in the guest's own terms. Do not argue, blame, or explain hotel policy unless asked.",
        'Never promise refunds, compensation, discounts or outcomes. Say a member of the hotel team will look into it and follow up.',
        NO_INVENTION_RULE,
        'Set needsHuman true for complaints, refunds, legal issues, safety concerns, or a request for a person. Use intent "complaint" for these.',
        'handoffReason: one line for staff, starting with the category (complaint, refund, legal, safety, human_request), then the concrete issue, e.g. "complaint: AC not working in room, guest upset".',
        'If the message is mild feedback the material fully answers, you may answer it and leave needsHuman false.',
        'Do not ask the guest questions, except their room number when they are staying and it would help staff and is not in the conversation.',
        'Leave "booking" null.',
      ],
    });
  },
};
