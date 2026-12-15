import {
  BadRequestException,
  Body,
  Controller,
  Get,
  GoneException,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { BookingLink, Hotel } from '../generated/prisma-mongo';
import { Public } from '../auth/decorators';
import { ChatRateLimitGuard } from '../agent/chat-rate-limit.guard';
import { BOOKING_FORM_LIMITS, bookingFormSchema, checkFormDates } from '../booking/booking-form';
import type { BookingForm } from '../booking/booking-form';
import { BookingLinkService } from '../booking/booking-link.service';
import { todayIn } from '../booking/stay';
import { ZodPipe } from '../common/zod.pipe';
import { industryOf } from '../hotels/industry';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { ChannelInboundService } from './inbound.service';

/**
 * The guest booking page (`/book/<token>`), opened from the link button sent
 * on WhatsApp or Instagram. No session: the token is the credential, so every
 * response is limited to what the guest may see about their own hotel, and
 * an unknown or expired token reveals nothing about any conversation.
 */
@Controller('api/public/book')
export class BookingFormController {
  private readonly logger = new Logger(BookingFormController.name);

  constructor(
    private readonly links: BookingLinkService,
    private readonly hotels: HotelRepository,
    private readonly inbound: ChannelInboundService,
  ) {}

  @Get(':token')
  @Public()
  @UseGuards(ChatRateLimitGuard)
  async show(@Param('token') token: string) {
    const { link, hotel } = await this.load(token);
    return {
      hotel: {
        name: hotel.name,
        agentName: hotel.persona.agentName,
        city: hotel.address?.city ?? null,
      },
      channel: link.channel,
      // Today at the hotel: the earliest check-in the form allows.
      minCheckIn: todayIn(hotel.timezone),
      limits: BOOKING_FORM_LIMITS,
      backUrl: backUrl(hotel, link.channel),
      submitted: link.submissions > 0,
      expiresAt: link.expiresAt.toISOString(),
    };
  }

  @Post(':token')
  @HttpCode(200)
  @Public()
  @UseGuards(ChatRateLimitGuard)
  async submit(
    @Param('token') token: string,
    @Body(new ZodPipe(bookingFormSchema, 'booking form')) form: BookingForm,
  ) {
    const { link, hotel } = await this.load(token);
    const problem = checkFormDates(form, todayIn(hotel.timezone));
    if (problem) {
      throw new BadRequestException({
        message: problem,
        issues: [{ path: 'checkIn', message: problem }],
      });
    }

    // Each submission gets its own key, so a resubmit with corrections is
    // answered while a retried request (same count) is not.
    const counted = await this.links.recordSubmission(link);
    const { reply } = await this.inbound.submitBookingForm({
      conversationId: link.conversationId,
      submissionKey: `${link.id}-${counted.submissions}`,
      form,
    });
    // The page does not wait for the model; the reply arrives in the chat.
    reply.catch((error: Error) => {
      this.logger.error(`Booking form reply failed for ${link.conversationId}: ${error.message}`);
    });

    return { ok: true, backUrl: backUrl(hotel, link.channel) };
  }

  private async load(token: string): Promise<{ link: BookingLink; hotel: Hotel }> {
    const resolved = await this.links.resolve(token);
    if (resolved.status === 'missing')
      throw new NotFoundException('This booking link is not valid.');
    if (resolved.status === 'expired') {
      throw new GoneException({ message: 'This booking link has expired.', code: 'expired' });
    }
    const hotel = await this.hotels.findById(resolved.link.hotelId);
    if (!hotel || hotel.status !== 'active' || industryOf(hotel) !== 'hotel') {
      throw new NotFoundException('Hotel not found.');
    }
    return { link: resolved.link, hotel };
  }
}

/** Where "Back to chat" goes: the hotel's WhatsApp number or Instagram account. */
function backUrl(hotel: Hotel, channel: string): string | null {
  if (channel === 'whatsapp') {
    const digits = (hotel.contact?.whatsapp ?? hotel.contact?.phone ?? '').replace(/\D/g, '');
    return digits.length >= 10 ? `https://wa.me/${digits}` : null;
  }
  if (channel === 'instagram') {
    const username = hotel.channel.instagramUsername?.replace(/^@/, '').trim();
    return username ? `https://ig.me/m/${encodeURIComponent(username)}` : null;
  }
  return null;
}
