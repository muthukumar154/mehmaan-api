import { describeStay, type StaySlots } from './stay';

/**
 * WhatsApp Flow answers → booking slots.
 *
 * A static Flow posts back a flat object of the fields the guest filled in.
 * Field names come from the Flow JSON, so the canonical names are documented
 * and a few common aliases are accepted; anything unrecognised is ignored
 * rather than guessed at.
 *
 * Pure: the same response always produces the same booking, which is what the
 * eval asserts without a model or a Meta account.
 */

export const FLOW_FIELDS = {
  checkIn: ['check_in', 'checkin', 'check_in_date', 'arrival', 'arrival_date'],
  checkOut: ['check_out', 'checkout', 'check_out_date', 'departure', 'departure_date'],
  adults: ['adults', 'adult', 'adult_count', 'num_adults', 'guests'],
  children: ['children', 'child', 'child_count', 'num_children'],
  rooms: ['rooms', 'room_count', 'num_rooms'],
  roomType: ['room_type', 'room_name', 'room_category', 'accommodation'],
} as const;

export interface FlowBooking {
  checkIn: string | null;
  checkOut: string | null;
  adults: number | null;
  children: number | null;
  rooms: number | null;
  roomType: string | null;
}

export function normalizeFlowResponse(
  response: Record<string, unknown> | null | undefined,
): FlowBooking | null {
  if (!response) return null;

  const fields = new Map(
    Object.entries(response).map(([key, value]) => [key.trim().toLowerCase(), value]),
  );
  const pick = (aliases: readonly string[]): unknown => {
    for (const alias of aliases) {
      const value = fields.get(alias);
      if ((typeof value === 'string' || typeof value === 'number') && String(value).trim() !== '') {
        return value;
      }
    }
    return null;
  };

  return {
    checkIn: asText(pick(FLOW_FIELDS.checkIn)),
    checkOut: asText(pick(FLOW_FIELDS.checkOut)),
    adults: asCount(pick(FLOW_FIELDS.adults)),
    children: asCount(pick(FLOW_FIELDS.children)),
    rooms: asCount(pick(FLOW_FIELDS.rooms)),
    roomType: asText(pick(FLOW_FIELDS.roomType)),
  };
}

/**
 * The Flow is authoritative for anything the guest filled in; the model may
 * still have picked up details from the surrounding chat. `null` means "not
 * said", so a missing Flow field never erases a model slot.
 */
export function mergeBookingSlots(
  model: Partial<FlowBooking> | null | undefined,
  flow: FlowBooking | null | undefined,
): FlowBooking | null {
  if (!model && !flow) return null;
  return {
    checkIn: flow?.checkIn ?? model?.checkIn ?? null,
    checkOut: flow?.checkOut ?? model?.checkOut ?? null,
    adults: flow?.adults ?? model?.adults ?? null,
    children: flow?.children ?? model?.children ?? null,
    rooms: flow?.rooms ?? model?.rooms ?? null,
    roomType: flow?.roomType ?? model?.roomType ?? null,
  };
}

/** A guest-readable line, so the model sees a normal message, not a form dump. */
export function describeFlowBooking(booking: FlowBooking | null): string {
  if (!booking) return 'I shared my stay details.';
  const stay: StaySlots = {
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    adults: booking.adults,
    children: booking.children,
    rooms: booking.rooms,
  };
  const parts = [describeStay(stay), booking.roomType].filter((part): part is string =>
    Boolean(part),
  );
  return parts.length
    ? `I shared my stay details: ${parts.join(', ')}.`
    : 'I shared my stay details.';
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = value.trim();
    return text || null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asCount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value === 'string' && /^\d{1,3}$/.test(value.trim())) return Number(value.trim());
  return null;
}
