import { z } from 'zod';
import type { RenderedEmail } from './inquiry-email';

/**
 * The shop's email when a post to Instagram could not be made, after the
 * retries. Stored as data, rendered when sent. Pure.
 */

export const postFailedEmailSchema = z.object({
  shopName: z.string().trim().min(1),
  code: z.string().trim().min(1),
  productName: z.string().trim().min(1),
  /** "25 Dec, 6:30 pm" in India time. */
  when: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  postsUrl: z.string().trim().min(1),
});

export type PostFailedEmailData = z.infer<typeof postFailedEmailSchema>;

export function renderPostFailedEmail(data: PostFailedEmailData): RenderedEmail {
  const subject = `Instagram post not made: ${data.code} — ${data.shopName}`;
  const lines = [
    `The Instagram post of ${data.productName} (${data.code}) for ${data.when} could not be made.`,
    '',
    `Reason: ${data.reason}`,
    '',
    'Fix the reason, then press "Try again" on the Posts page.',
    '',
    `Open posts: ${data.postsUrl}`,
  ];
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">${lines
    .map((line) =>
      line.startsWith('Open posts: ')
        ? `<p><a href="${escapeHtml(data.postsUrl)}">Open posts</a></p>`
        : line
          ? `<div>${escapeHtml(line)}</div>`
          : '<br>',
    )
    .join('')}</div>`;
  return { subject, text: lines.join('\n'), html };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
