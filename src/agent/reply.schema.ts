import { z } from 'zod';
import { bookingFormSchema } from '../booking/booking-form';
import { REPLY_INTENTS } from '../common/intents';

/**
 * The reply contract. One object per turn: guest-facing text plus the small
 * amount of routing state the rest of the system needs. Kept deliberately
 * small — anything the prompt could express in prose but the code must branch on
 * belongs here.
 */

/**
 * What the model heard about the stay, not what the hotel will do about it.
 *
 * Every field is optional and nullable: an absent value means the guest has not
 * said it yet, which is exactly how the code distinguishes progress from a
 * filled-in guess. Dates are ISO calendar days, resolved against the hotel's
 * local date in the prompt.
 */
export const bookingSlotsSchema = z.object({
  checkIn: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
    .nullish(),
  checkOut: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
    .nullish(),
  adults: z.number().int().min(1).max(20).nullish(),
  children: z.number().int().min(0).max(20).nullish(),
  rooms: z.number().int().min(1).max(20).nullish(),
  roomType: z.string().trim().max(80).nullish(),
});

export type BookingSlots = z.infer<typeof bookingSlotsSchema>;

/**
 * One choice the guest can tap. `value` is what the guest would have typed; it
 * defaults to the title so a model can return plain strings.
 */
export const replyOptionSchema = z.object({
  title: z.string().trim().min(1).max(80),
  value: z.string().trim().max(300).nullish(),
  description: z.string().trim().max(200).nullish(),
});

export const replyOptionInputSchema = z.union([
  z
    .string()
    .trim()
    .min(1)
    .max(80)
    .transform((title) => ({ title, value: title, description: null })),
  replyOptionSchema.transform((option) => ({
    title: option.title,
    value: option.value?.trim() || option.title,
    description: option.description?.trim() || null,
  })),
]);

export type ReplyOption = z.infer<typeof replyOptionInputSchema>;

/** A link button. The URL is validated against the hotel's own links later. */
export const replyCtaSchema = z.object({
  label: z.string().trim().min(1).max(80),
  url: z.string().trim().min(1).max(2_000),
});

export const replyDecisionSchema = z.object({
  reply: z.string().trim().min(1).max(1_200),
  intent: z.enum(REPLY_INTENTS),
  confidence: z.number().min(0).max(1),
  needsHuman: z.boolean().default(false),
  handoffReason: z.string().trim().max(300).nullish(),
  askedQuestion: z.string().trim().max(300).nullish(),
  booking: bookingSlotsSchema.nullish(),
  options: z.array(replyOptionInputSchema).max(10).default([]),
  cta: replyCtaSchema.nullish(),
  /** Offer the booking form; the server makes the link, never the model. */
  bookingForm: z.boolean().nullish(),
});

export type ReplyDecision = z.infer<typeof replyDecisionSchema>;

export const chatBodySchema = z.object({
  message: z.string().trim().min(1, 'Write a message.').max(2_000),
  sessionId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,64}$/, 'sessionId must be 8–64 letters, digits, dash or underscore.')
    .optional(),
  locale: z.enum(['en', 'hi', 'hinglish']).optional(),
  clientMessageId: z.string().trim().min(1).max(100).optional(),
});

export type ChatBody = z.infer<typeof chatBodySchema>;

/** The booking form submitted from inside the website widget. */
export const chatBookingBodySchema = z.object({
  sessionId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,64}$/, 'sessionId must be 8–64 letters, digits, dash or underscore.'),
  locale: z.enum(['en', 'hi', 'hinglish']).optional(),
  clientMessageId: z.string().trim().min(1).max(100).optional(),
  form: bookingFormSchema,
});

export type ChatBookingBody = z.infer<typeof chatBookingBodySchema>;
