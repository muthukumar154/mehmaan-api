import { z } from 'zod';
import { describeStay, missingBookingFields, nightsBetween, todayIn } from '../../../booking/stay';
import { GROUNDING_RULE, NO_INVENTION_RULE, ONE_QUESTION_RULE } from '../../prompt-parts';
import { replyDecisionSchema } from '../../reply.schema';
import type { Specialist, SpecialistContext } from '../types';
import { assemble } from './common';
import { optionLabel } from '../../../booking/meal-plan';

/**
 * The stay itself: collecting dates and guests, quoting from a live provider
 * when one is connected, and changing or cancelling the guest's own enquiry.
 *
 * The extra `inquiryAction` field never reaches storage: the orchestrator
 * strips it and acts on it, so the reply contract stays unchanged.
 */

export const bookingDecisionSchema = replyDecisionSchema.extend({
  inquiryAction: z.enum(['update', 'cancel']).nullish(),
});

export type BookingDecision = z.infer<typeof bookingDecisionSchema>;

export const bookingSpecialist: Specialist<BookingDecision> = {
  id: 'booking',
  schema: bookingDecisionSchema,
  maxTokens: 700,
  build(context) {
    return assemble(context, {
      role: 'the reservations assistant',
      rules: [
        GROUNDING_RULE,
        NO_INVENTION_RULE,
        'Use intent "booking" for anything about a stay; use "rates" only for a price question with no stay details.',
        context.mode === 'primary' ? ONE_QUESTION_RULE : null,
        'If the guest asks something you cannot answer from the material, say the hotel team will confirm.',
      ],
      turnSections: [...stayRules(context), ...quoteRules(context), ...inquiryRules(context)],
      extraOutputFields: ['  "inquiryAction": null'],
    });
  },
};

function stayRules(context: SpecialistContext): string[] {
  const today = todayIn(context.hotel.timezone, context.now);
  const known = describeStay(context.stay);
  const missing = context.stay ? missingBookingFields(context.stay) : null;

  return [
    '',
    'BOOKING',
    '- A stay request includes Hinglish such as "room chahiye" or "12 se 14 Jan".',
    `- Put only details the guest actually stated into "booking"; never guess. Today at the hotel is ${today}.`,
    '- Dates are YYYY-MM-DD and must be today or later, with check-out after check-in. With no year, use the next occurrence on or after today.',
    context.supportsInteractive && context.mode === 'primary'
      ? '- If several details are still missing, prefer offering the booking form ("bookingForm": true) over asking one at a time.'
      : '- Collect in this order, at most one question per reply: check-in date, check-out date, adults, rooms.',
    '- Name a room type only if the guest named one that appears in the knowledge base.',
    ...(known ? [`- Already known: ${known}.`] : []),
    ...(missing?.length ? [`- Still needed: ${missing.join(', ')}.`] : []),
    ...(missing && !missing.length && context.mode === 'primary'
      ? [
          context.quote
            ? '- All details are collected. Do not offer services the guest did not ask about (airport pickup, upgrades, packages): the live rooms are the answer.'
            : '- All details are collected. Confirm them back in one sentence. If the material describes a better room or package that fits these guests, you may suggest it once.',
        ]
      : []),
  ];
}

function quoteRules(context: SpecialistContext): string[] {
  const quote = context.quote;
  if (!quote) {
    return [
      '- Never confirm availability, hold a room, or quote a price. If check-in, check-out or adults are still missing, ask for them: live rooms are shown once they are known. Otherwise say the hotel team will confirm.',
    ];
  }

  const nights = nightsBetween(context.stay);
  const room = quote.quote.roomName ?? 'a room';
  if (!quote.roomChosen && quote.options?.length > 1) {
    const forStay = nights ? ` (${nights} night${nights === 1 ? '' : 's'})` : '';
    return [
      '',
      'LIVE AVAILABILITY (from the booking system, just now)',
      `- These rooms are available for the stay above${forStay}, cheapest first:`,
      ...quote.options.map((option) =>
        quote.showRate
          ? `  - ${optionLabel(option)}: ${option.currency} ${option.nightlyRate} per night`
          : `  - ${optionLabel(option)}`,
      ),
      quote.showRate
        ? '- You may state these nightly rates exactly, before any taxes the material mentions.'
        : '- Do not state any rate or price. Say the hotel team will share the rates.',
      '- Each line is a room with its meal plan (room only, with breakfast, breakfast & dinner, all meals). When the guest picks one, put the exact label of that line in "booking.roomType".',
      '- Every room, meal plan and price above is shown as a card with a Book now button under your reply. Write ONE short sentence, e.g. "Here are the rooms available for 10 to 12 Jan for 2 adults. Tap Book now on the one you like." Write dates the way guests do ("10 Jan", not "2027-01-10"). Do not list the rooms, meal plans or prices, and never mention a booking page.',
      '- Never say a room is booked, held, reserved or confirmed, and never offer to hold or reserve one: the guest books with the Book now button.',
      '- Leave "options" empty: the room cards are the choices.',
      '- Only these rooms and rates come from the booking system. Do not mention any other room or price.',
    ];
  }
  return [
    '',
    'LIVE AVAILABILITY (from the booking system, just now)',
    `- ${room} is available for the stay above${nights ? ` (${nights} night${nights === 1 ? '' : 's'})` : ''}.`,
    quote.showRate
      ? `- Nightly rate: ${quote.quote.currency} ${quote.quote.nightlyRate}. You may state this rate exactly, as a nightly rate before any taxes the material mentions.`
      : '- Do not state any rate or price. Say the hotel team will share the rate.',
    '- You may say the room is available. Never say it is booked, held, reserved or confirmed, and never offer to hold or reserve it.',
    '- A Book now button is shown under your reply when the stay is complete: invite the guest to tap it to see the booking summary. Leave "options" empty.',
    '- Only this room and rate come from the booking system. Do not quote any other room or price.',
  ];
}

function inquiryRules(context: SpecialistContext): string[] {
  const inquiry = context.inquiry;
  if (!inquiry || context.mode !== 'primary') {
    return ['- Leave "inquiryAction" null.'];
  }
  const stay = describeStay(inquiry.stay) ?? 'no details yet';
  return [
    '',
    'EXISTING ENQUIRY',
    `- This guest already has an enquiry (status: ${inquiry.status}; ${stay}${
      inquiry.roomName ? `; room: ${inquiry.roomName}` : ''
    }).`,
    `- If they want to change the dates, guests or rooms, put only the new values in "booking" and set "inquiryAction": "update". ${
      context.quote
        ? 'The live rooms for the stay are shown under your reply: point the guest to them. Do not say the hotel team will confirm.'
        : 'Say the hotel team will confirm the change.'
    }`,
    '- If they clearly ask to cancel the enquiry, set "inquiryAction": "cancel" and confirm briefly that it is cancelled. Do not ask why and do not try to talk them out of it.',
    '- Never cancel unless the guest explicitly asked. A question about the cancellation policy is not a cancellation.',
    '- Otherwise leave "inquiryAction" null.',
  ];
}
