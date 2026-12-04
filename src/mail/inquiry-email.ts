import { z } from 'zod';
import { readableDate } from '../booking/stay';

/**
 * The enquiry notification, rendered as data first and text second.
 *
 * The outbox stores the structured payload, not the finished message, so a row
 * queued today is still readable if the wording changes before it is sent.
 * Rendering is pure: the same payload always produces the same subject, body
 * and link, which is what the eval asserts.
 */

export const inquiryEmailSchema = z.object({
  hotelName: z.string().trim().min(1),
  guest: z
    .object({
      name: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      username: z.string().nullable().optional(),
      email: z.string().nullable().optional(),
    })
    .default({}),
  stay: z.object({
    checkIn: z.string().nullable().optional(),
    checkOut: z.string().nullable().optional(),
    adults: z.number().nullable().optional(),
    children: z.number().nullable().optional(),
    rooms: z.number().nullable().optional(),
  }),
  roomName: z.string().nullable().optional(),
  channel: z.string().trim().min(1),
  inboxUrl: z.string().trim().min(1),
  notes: z.string().nullable().optional(),
});

export type InquiryEmailData = z.infer<typeof inquiryEmailSchema>;

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export function renderInquiryEmail(data: InquiryEmailData): RenderedEmail {
  const guestLabel =
    clean(data.guest?.name) ?? clean(data.guest?.phone) ?? clean(data.guest?.username) ?? 'A guest';
  const dates = describeDates(data.stay);
  const subject = `New stay enquiry${dates ? ` — ${dates}` : ''} — ${data.hotelName}`;

  const lines: string[] = [
    `${guestLabel} asked about a stay on ${channelLabel(data.channel)}.`,
    '',
    'No price has been quoted and no room is held. Confirm availability with the guest.',
    '',
  ];

  const facts: Array<[string, string | null]> = [
    ['Check-in', data.stay.checkIn ? readableDate(data.stay.checkIn) : null],
    ['Check-out', data.stay.checkOut ? readableDate(data.stay.checkOut) : null],
    ['Nights', nightsLabel(data.stay)],
    ['Guests', guestsLabel(data.stay)],
    ['Rooms', countLabel(data.stay.rooms, 'room')],
    ['Room type', clean(data.roomName)],
    ['Guest', guestLabel],
    ['Phone', clean(data.guest?.phone)],
    ['Email', clean(data.guest?.email)],
    ['Channel', channelLabel(data.channel)],
    ['Notes', clean(data.notes)],
  ];

  for (const [label, value] of facts) {
    if (value) lines.push(`${label}: ${value}`);
  }

  lines.push('', `Open the enquiry: ${data.inboxUrl}`, '', '— Mehmaan AI');
  const text = lines.join('\n');

  const html = [
    `<p><strong>${escapeHtml(guestLabel)}</strong> asked about a stay on ${escapeHtml(
      channelLabel(data.channel),
    )}.</p>`,
    '<p>No price has been quoted and no room is held. Confirm availability with the guest.</p>',
    '<table cellpadding="4" cellspacing="0" border="0">',
    ...facts
      .filter(([, value]) => Boolean(value))
      .map(
        ([label, value]) =>
          `<tr><td><strong>${escapeHtml(label)}</strong></td><td>${escapeHtml(
            value as string,
          )}</td></tr>`,
      ),
    '</table>',
    `<p><a href="${escapeHtml(data.inboxUrl)}">Open the enquiry</a></p>`,
    '<p>— Mehmaan AI</p>',
  ].join('\n');

  return { subject, text, html };
}

function describeDates(stay: InquiryEmailData['stay']): string | null {
  if (stay.checkIn && stay.checkOut) {
    return `${readableDate(stay.checkIn)} to ${readableDate(stay.checkOut)}`;
  }
  if (stay.checkIn) return `arriving ${readableDate(stay.checkIn)}`;
  if (stay.checkOut) return `leaving ${readableDate(stay.checkOut)}`;
  return null;
}

function nightsLabel(stay: InquiryEmailData['stay']): string | null {
  if (!stay.checkIn || !stay.checkOut) return null;
  const from = Date.parse(`${stay.checkIn}T00:00:00Z`);
  const to = Date.parse(`${stay.checkOut}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) return null;
  const nights = Math.round((to - from) / 86_400_000);
  return `${nights} night${nights === 1 ? '' : 's'}`;
}

function guestsLabel(stay: InquiryEmailData['stay']): string | null {
  const parts: string[] = [];
  if (stay.adults) parts.push(countLabel(stay.adults, 'adult') as string);
  if (stay.children) parts.push(countLabel(stay.children, 'child', 'children') as string);
  return parts.length ? parts.join(', ') : null;
}

function countLabel(
  value: number | null | undefined,
  singular: string,
  plural = `${singular}s`,
): string | null {
  if (!value) return null;
  return `${value} ${value === 1 ? singular : plural}`;
}

/**
 * An enquiry can arrive on a channel the email does not know about yet; showing
 * the raw name is better than hiding which door the guest came through.
 */
function channelLabel(channel: string): string {
  const labels: Record<string, string> = {
    whatsapp: 'WhatsApp',
    instagram: 'Instagram',
    web: 'the website chat',
  };
  return labels[channel] ?? channel;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
