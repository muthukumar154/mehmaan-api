import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { BookingLink, Conversation } from '../generated/prisma-mongo';
import { ConfigService } from '../config/config.service';
import { BookingLinkRepository } from '../prisma/mongo/repositories/booking-link.repository';

/** Matches the 24-hour reply window: after it the bot could not answer anyway. */
export const BOOKING_LINK_TTL_MS = 24 * 60 * 60 * 1_000;

export type ResolvedBookingLink =
  | { status: 'ok'; link: BookingLink }
  | { status: 'expired'; link: BookingLink }
  | { status: 'missing' };

/**
 * Links to the booking form. The token is the only credential the page has, so
 * it is long and random, and only its SHA-256 is stored: a database read does
 * not hand out working links. Links are reusable until they expire.
 */
@Injectable()
export class BookingLinkService {
  constructor(
    private readonly links: BookingLinkRepository,
    private readonly config: ConfigService,
  ) {}

  async create(conversation: Conversation, now: Date = new Date()): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.links.create({
      tokenHash: hashToken(token),
      hotelId: conversation.hotelId,
      conversationId: conversation.id,
      channel: conversation.channel,
      expiresAt: new Date(now.getTime() + BOOKING_LINK_TTL_MS),
    });
    return `${this.config.bookingPageBaseUrl}/book/${token}`;
  }

  async resolve(token: string, now: Date = new Date()): Promise<ResolvedBookingLink> {
    // A malformed token is never looked up: base64url of 32 bytes is 43 chars.
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { status: 'missing' };
    const link = await this.links.findByTokenHash(hashToken(token));
    if (!link) return { status: 'missing' };
    if (link.expiresAt.getTime() <= now.getTime()) return { status: 'expired', link };
    return { status: 'ok', link };
  }

  recordSubmission(link: BookingLink): Promise<BookingLink> {
    return this.links.recordSubmission(link.id);
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
