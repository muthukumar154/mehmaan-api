import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Hotel, Reservation } from '../generated/prisma-mongo';
import { ChannelOutboundService } from '../channels/outbound.service';
import type { ChannelName } from '../channels/channel.types';
import { ReservationService } from '../booking/direct/reservation.service';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { decisionText } from './reservation-messages';

const SWEEP_EVERY_MS = 60 * 1_000;
const FIRST_SWEEP_AFTER_MS = 15 * 1_000;

export type GuestNotice = 'sent' | 'window_closed' | 'no_chat' | 'none';

/**
 * Tells the guest, in their chat, what happened to their booking request, and
 * expires requests whose hold ran out (once a minute).
 *
 * WhatsApp only allows free-form messages within 24 hours of the guest's last
 * message. Outside that window nothing is queued and the caller says so, so
 * staff know to phone the guest instead.
 */
@Injectable()
export class ReservationNotifier implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReservationNotifier.name);
  private timers: NodeJS.Timeout[] = [];
  private sweeping = false;

  constructor(
    private readonly reservations: ReservationService,
    private readonly outbound: ChannelOutboundService,
    private readonly conversations: ConversationRepository,
  ) {}

  onApplicationBootstrap(): void {
    const run = () => void this.sweep();
    this.timers = [setTimeout(run, FIRST_SWEEP_AFTER_MS), setInterval(run, SWEEP_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
  }

  onModuleDestroy(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  /** Expires due requests and tells each guest. Never throws. */
  async sweep(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      const expired = await this.reservations.expireDue(now);
      for (const { hotel, reservation } of expired) {
        this.logger.log(`Booking request ${reservation.code} expired; rooms released`);
        await this.tellGuest(hotel, reservation, null);
      }
      return expired.length;
    } catch (error) {
      this.logger.warn(`Booking request sweep failed: ${(error as Error).message}`);
      return 0;
    } finally {
      this.sweeping = false;
    }
  }

  /** Queues the decision message in the guest's chat, if there is one and it is open. */
  async tellGuest(
    hotel: Hotel,
    reservation: Reservation,
    note: string | null,
  ): Promise<GuestNotice> {
    const text = decisionText(reservation, hotel.name, note);
    if (!text) return 'none';
    if (!reservation.conversationId) return 'no_chat';
    try {
      const conversation = await this.conversations.findById(reservation.conversationId);
      if (!conversation) return 'no_chat';
      const windowEndsAt = conversation.serviceWindowEndsAt;
      if (!windowEndsAt || windowEndsAt.getTime() <= Date.now()) return 'window_closed';
      await this.outbound.queue({
        hotelId: hotel.id,
        conversationId: conversation.id,
        channel: conversation.channel as ChannelName,
        text,
        // One message per decision, even if the request is retried.
        clientMessageId: `reservation:${reservation.id}:${reservation.status}`,
        payload: { intent: 'reservation_update', reservationId: reservation.id },
      });
      return 'sent';
    } catch (error) {
      this.logger.warn(
        `Could not message the guest about ${reservation.code}: ${(error as Error).message}`,
      );
      return 'none';
    }
  }
}
