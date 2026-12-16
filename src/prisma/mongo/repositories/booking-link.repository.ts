import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { BookingLink } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/** Booking-form links. The token itself is never stored, only its hash. */
@Injectable()
export class BookingLinkRepository {
  private readonly client = mongoClient;

  create(input: {
    tokenHash: string;
    hotelId: string;
    conversationId: string;
    channel: string;
    expiresAt: Date;
  }): Promise<BookingLink> {
    return this.client.bookingLink.create({
      data: { id: randomUUID().replace(/-/g, ''), ...input },
    });
  }

  findByTokenHash(tokenHash: string): Promise<BookingLink | null> {
    return this.client.bookingLink.findUnique({ where: { tokenHash } });
  }

  /** Counts a submission; the number also keys the stored guest message. */
  recordSubmission(id: string): Promise<BookingLink> {
    return this.client.bookingLink.update({
      where: { id },
      data: { submissions: { increment: 1 }, lastSubmittedAt: new Date() },
    });
  }
}
