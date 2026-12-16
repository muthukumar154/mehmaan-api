import { z } from 'zod';
import { describeStay, isIsoDate, type StaySlots } from './stay';

/**
 * The booking form: our own web page (`/book/<token>`, or the form inside the
 * website widget) that replaced the WhatsApp Flow. The guest fills in their
 * stay; the submission becomes a guest turn whose slots win over anything the
 * model inferred from the chat.
 *
 * Pure: validation and wording are evaluated without a model or a database.
 */

export const BOOKING_FORM_LIMITS = {
  adults: { min: 1, max: 12 },
  children: { min: 0, max: 6 },
  rooms: { min: 1, max: 4 },
  childAge: { min: 0, max: 17 },
  specialRequests: 500,
} as const;

/** Phone with or without a country code, e.g. 9876543210 or +919876543210. */
export const PHONE_PATTERN = /^\+?[0-9]{10,13}$/;

const count = (min: number, max: number) => z.number().int().min(min).max(max);

/** The page posts this; `today` (hotel time) is checked separately. */
export const bookingFormSchema = z
  .object({
    guestName: z.string().trim().min(2).max(80),
    phone: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s-]/g, ''))
      .pipe(z.string().regex(PHONE_PATTERN)),
    email: z.string().trim().toLowerCase().email().max(120),
    checkIn: z.string().refine(isIsoDate, 'Invalid date'),
    checkOut: z.string().refine(isIsoDate, 'Invalid date'),
    adults: count(BOOKING_FORM_LIMITS.adults.min, BOOKING_FORM_LIMITS.adults.max),
    children: count(BOOKING_FORM_LIMITS.children.min, BOOKING_FORM_LIMITS.children.max),
    childAges: z
      .array(count(BOOKING_FORM_LIMITS.childAge.min, BOOKING_FORM_LIMITS.childAge.max))
      .max(BOOKING_FORM_LIMITS.children.max)
      .default([]),
    rooms: count(BOOKING_FORM_LIMITS.rooms.min, BOOKING_FORM_LIMITS.rooms.max),
    specialRequests: z
      .string()
      .trim()
      .max(BOOKING_FORM_LIMITS.specialRequests)
      .optional()
      .transform((value) => value || null),
  })
  .strict()
  .superRefine((form, ctx) => {
    if (form.checkOut <= form.checkIn) {
      ctx.addIssue({
        code: 'custom',
        path: ['checkOut'],
        message: 'Check-out must be after check-in.',
      });
    }
    if (form.childAges.length !== form.children) {
      ctx.addIssue({
        code: 'custom',
        path: ['childAges'],
        message: 'Give an age for each child.',
      });
    }
  });

export type BookingForm = z.infer<typeof bookingFormSchema>;

/** Dates are compared with the hotel's "today"; the schema cannot know it. */
export function checkFormDates(form: BookingForm, today: string): string | null {
  if (form.checkIn < today) return 'Check-in cannot be in the past.';
  return null;
}

/** The stay slots a submission or a typed message contributes to a turn. */
export interface BookingFormData {
  checkIn: string | null;
  checkOut: string | null;
  adults: number | null;
  children: number | null;
  rooms: number | null;
  roomType: string | null;
}

export function formSlots(form: BookingForm): BookingFormData {
  return {
    checkIn: form.checkIn,
    checkOut: form.checkOut,
    adults: form.adults,
    children: form.children,
    rooms: form.rooms,
    roomType: null,
  };
}

/**
 * The form is authoritative for anything the guest filled in; the model may
 * still have picked up details from the surrounding chat. `null` means "not
 * said", so a missing form field never erases a model slot.
 */
export function mergeBookingSlots(
  model: Partial<BookingFormData> | null | undefined,
  form: BookingFormData | null | undefined,
): BookingFormData | null {
  if (!model && !form) return null;
  return {
    checkIn: form?.checkIn ?? model?.checkIn ?? null,
    checkOut: form?.checkOut ?? model?.checkOut ?? null,
    adults: form?.adults ?? model?.adults ?? null,
    children: form?.children ?? model?.children ?? null,
    rooms: form?.rooms ?? model?.rooms ?? null,
    roomType: form?.roomType ?? model?.roomType ?? null,
  };
}

/** "Under 1" for 0, otherwise the age in years. */
export function childAgeLabel(age: number): string {
  return age === 0 ? 'under 1' : String(age);
}

/**
 * A guest-readable line, so the model and the inbox see a normal message
 * rather than a form dump. Contact details stay out of it: they are on the
 * lead, and the model does not need them to quote.
 */
export function describeBookingForm(form: BookingForm): string {
  const stay: StaySlots = {
    checkIn: form.checkIn,
    checkOut: form.checkOut,
    adults: form.adults,
    children: form.children,
    rooms: form.rooms,
  };
  const parts = [describeStay(stay)];
  if (form.childAges.length) {
    parts.push(`child ages ${form.childAges.map(childAgeLabel).join(', ')}`);
  }
  const line = `I filled in the booking form: ${parts.filter(Boolean).join('; ')}.`;
  return form.specialRequests ? `${line} Special requests: ${form.specialRequests}` : line;
}
