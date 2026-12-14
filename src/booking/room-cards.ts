import type { ReplyOption } from '../agent/reply.schema';
import type { ContentPayload } from '../channels/rich';
import type { StayQuote } from './quote.service';
import { mealPlanLabel, optionLabel } from './meal-plan';
import { readableDate } from './stay';

/**
 * Available rooms from the booking provider as guest choices.
 *
 * Sent as a `rooms` content payload, so channels that can show cards render
 * them like the catalogue does: a WhatsApp interactive carousel (no message
 * template), an Instagram generic card, a card strip in the web widget. The
 * same rooms are also the reply's options, so a channel without cards (or a
 * room without a photo) still gets buttons or a list. Book now sends
 * "Book the <room>", which BookingStepService answers with the summary.
 */

const MAX_ROOMS = 10;

export interface RoomChoices {
  content: ContentPayload;
  options: ReplyOption[];
}

/** Null unless the guest still has to pick between two or more rooms. */
export function roomChoices(
  quote: StayQuote,
  reply: string,
  nights: number | null = null,
): RoomChoices | null {
  if (quote.roomChosen || quote.options.length < 2) return null;
  const rooms = quote.options.filter((option) => option.roomName?.trim()).slice(0, MAX_ROOMS);
  if (rooms.length < 2) return null;

  const cards = rooms.map((room, index) => {
    const name = room.roomName!.trim();
    // Djubo often sends the room name as its description; don't repeat it.
    const text = room.description?.trim() || null;
    const description = text && text.toLowerCase() !== name.toLowerCase() ? text : null;
    const details = cardDetails(room, quote.showRate, nights);
    // One card per room and meal plan: "Dlx · With breakfast".
    const label = optionLabel(room);
    const ids = room as { providerRoomId?: string | null; ratePlanId?: string | null };
    return {
      id: `r${index + 1}`,
      itemId: [ids.providerRoomId ?? name, ids.ratePlanId].filter(Boolean).join(':'),
      title: label,
      // WhatsApp cards hold ~160 characters: the prices win over the description.
      subtitle: (details.length ? details : [description]).filter(Boolean).join('\n'),
      imageUrl: room.photos?.[0] ?? null,
      value: `Book the ${label}`,
      room: {
        name,
        mealPlan: mealPlanLabel(room.ratePlanName),
        currency: room.currency,
        nightlyRate: quote.showRate ? room.nightlyRate : null,
        total: quote.showRate ? (room.totalPrice ?? null) : null,
        nights,
        roomsLeft: room.roomsRemaining ?? null,
      },
    };
  });

  return {
    content: {
      kind: 'rooms',
      categoryId: 'rooms',
      categoryName: 'Rooms',
      itemIds: cards.map((card) => card.itemId),
      intro: reply.trim() || 'These rooms are available for your dates. Tap Select to choose one.',
      cards,
      images: [],
      document: null,
    },
    options: cards.map((card) => ({
      title: card.title.slice(0, 80),
      value: card.value,
      description: card.subtitle ? card.subtitle.slice(0, 200) : null,
    })),
  };
}

/**
 * The room a guest picked with a room card's Book now ("Book the <room>"),
 * or the older Select wording ("I'd like the <room>"). Null otherwise.
 */
export function pickedRoom(text: string): string | null {
  const match = /^(?:Book the|I'd like the) (.{1,80})$/i.exec(text.trim());
  return match ? match[1].trim() : null;
}

/**
 * The card's lines under the title: price per night and total (with tax when
 * the provider gives it), then rooms left.
 *
 *   ₹2,625 / night incl. GST
 *   Total ₹7,875 incl. GST · 3 nights
 *   10 rooms left
 */
export function cardDetails(
  room: StayQuote['options'][number],
  showRate: boolean,
  nights: number | null,
): string[] {
  const lines: string[] = [];
  if (showRate) {
    const withTax = room.nightlyRateInclTax;
    lines.push(
      withTax != null
        ? `${money(withTax, room.currency)} / night incl. GST`
        : `${money(room.nightlyRate, room.currency)} / night`,
    );
    if (room.totalPrice != null) {
      const stay = nights ? ` · ${nights} night${nights === 1 ? '' : 's'}` : '';
      lines.push(`Total ${money(room.totalPrice, room.currency)} incl. GST${stay}`);
    }
  }
  const left = room.roomsRemaining;
  if (left != null && left > 0) lines.push(`${left} room${left === 1 ? '' : 's'} left`);
  return lines;
}

/** "₹7,875" or "₹21,577.50"; other currencies keep their code. */
export function money(value: number, currency: string): string {
  const whole = Number.isInteger(value);
  const amount = value.toLocaleString('en-IN', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return currency === 'INR' ? `₹${amount}` : `${currency} ${amount}`;
}

const PRICE = /(?:INR|₹|Rs\.?)\s?\d/gi;

/**
 * The text above the room cards. The cards already carry every room, meal plan
 * and price, so a reply that lists them again (or talks about a "booking page"
 * the guest cannot see) is replaced with one short line.
 */
export function roomsIntro(
  reply: string,
  quote: StayQuote,
  stay: { checkIn?: string | null; checkOut?: string | null; adults?: number | null } | null,
): string {
  const text = reply.toLowerCase();
  const listed = new Set(
    quote.options
      .map((option) => optionLabel(option).toLowerCase())
      .filter((label) => text.includes(label)),
  ).size;
  const rooms = new Set(
    quote.options
      .map((option) => option.roomName?.trim().toLowerCase() ?? '')
      .filter((name) => name && text.includes(name)),
  ).size;
  const prices = reply.match(PRICE)?.length ?? 0;
  if (!/booking page/i.test(reply) && listed < 3 && rooms < 3 && prices < 2) return reply;

  const dates =
    stay?.checkIn && stay.checkOut
      ? ` for ${readableDate(stay.checkIn)} to ${readableDate(stay.checkOut)}`
      : '';
  const guests = stay?.adults ? ` (${stay.adults} adult${stay.adults === 1 ? '' : 's'})` : '';
  return `Here are the rooms available${dates}${guests}. Tap Book now on the one you like.`;
}
