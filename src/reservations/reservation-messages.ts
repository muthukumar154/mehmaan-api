import type { Reservation } from '../generated/prisma-mongo';
import { mealPlanLabel } from '../booking/meal-plan';
import { readableDate } from '../booking/stay';
import { nightsOf } from '../booking/direct/dates';

/**
 * What the guest is told about their booking request, in chat. Pure, so the
 * wording can be tested without a database. Amounts are stored in paise.
 */

export function rupees(paise: number): string {
  const value = paise / 100;
  const whole = Number.isInteger(value);
  return `₹${value.toLocaleString('en-IN', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

/** "Quadruple Rooms · Room only" (× 2 when several rooms). */
export function roomLine(reservation: Pick<Reservation, 'rooms'>): string {
  const first = reservation.rooms[0];
  if (!first) return 'your room';
  const plan = first.ratePlanName || mealPlanLabel(first.mealPlan) || '';
  const count = reservation.rooms.length;
  return `${first.roomTypeName}${plan ? ` · ${plan}` : ''}${count > 1 ? ` × ${count}` : ''}`;
}

export function stayLine(reservation: Pick<Reservation, 'checkIn' | 'checkOut'>): string {
  const nights = nightsOf(reservation.checkIn, reservation.checkOut).length;
  return `${readableDate(reservation.checkIn)} → ${readableDate(reservation.checkOut)} (${nights} night${nights === 1 ? '' : 's'})`;
}

function guestsLine(reservation: Pick<Reservation, 'rooms'>): string {
  const adults = reservation.rooms.reduce((sum, room) => sum + room.adults, 0);
  const children = reservation.rooms.reduce((sum, room) => sum + room.children, 0);
  return [
    `${adults} adult${adults === 1 ? '' : 's'}`,
    children ? `${children} child${children === 1 ? '' : 'ren'}` : null,
  ]
    .filter(Boolean)
    .join(', ');
}

/** "15 Dec, 4:08 pm" in the hotel's time zone. */
export function holdUntil(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: timezone,
  }).format(date);
}

/** Sent right after the guest taps Confirm. */
export function requestReceivedText(
  reservation: Reservation,
  hotelName: string,
  timezone: string,
): string {
  return [
    `Thank you! Your booking request ${reservation.code} has been sent to ${hotelName}.`,
    '',
    `Room: ${roomLine(reservation)}`,
    `Dates: ${stayLine(reservation)}`,
    `Guests: ${guestsLine(reservation)}`,
    `Total: ${rupees(reservation.total)} incl. GST, paid at the hotel`,
    '',
    `Your room is held until ${holdUntil(reservation.holdExpiresAt, timezone)} while the hotel confirms. You'll get a message here as soon as they do.`,
  ].join('\n');
}

/** Sent when staff accept, reject or cancel, or the hold expires. Null when the guest needs no message. */
export function decisionText(
  reservation: Reservation,
  hotelName: string,
  note: string | null,
): string | null {
  const reason = note?.trim() ? `\n\nNote from the hotel: ${note.trim()}` : '';
  switch (reservation.status) {
    case 'confirmed':
      return (
        [
          `Good news! ${hotelName} has confirmed your booking ${reservation.code}.`,
          '',
          `Room: ${roomLine(reservation)}`,
          `Dates: ${stayLine(reservation)}`,
          `Guests: ${guestsLine(reservation)}`,
          `Total: ${rupees(reservation.total)} incl. GST, paid at the hotel`,
          `Check-in from ${reservation.policySnapshot.checkInTime}, check-out by ${reservation.policySnapshot.checkOutTime}.`,
        ].join('\n') + reason
      );
    case 'rejected':
      return (
        `Sorry, ${hotelName} couldn't confirm your booking request ${reservation.code} for ${stayLine(reservation)}. ` +
        'The room is no longer held. Reply here if you would like to try other dates or another room.' +
        reason
      );
    case 'expired':
      return (
        `Your booking request ${reservation.code} for ${stayLine(reservation)} has expired because the hotel could not confirm it in time, ` +
        'and the room is no longer held. Reply here and we will help you book again.'
      );
    case 'cancelled_hotel':
      return (
        `${hotelName} has cancelled your booking ${reservation.code} for ${stayLine(reservation)}. ` +
        'Reply here if you have any questions.' +
        reason
      );
    default:
      return null;
  }
}
