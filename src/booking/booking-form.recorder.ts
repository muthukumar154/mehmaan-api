import { Injectable, Logger } from '@nestjs/common';
import type { Conversation, Hotel } from '../generated/prisma-mongo';
import { InquiryRepository } from '../prisma/mongo/repositories/inquiry.repository';
import { LeadRepository } from '../prisma/mongo/repositories/lead.repository';
import { BookingService } from './booking.service';
import { formSlots, type BookingForm } from './booking-form';
import { todayIn } from './stay';

/**
 * Saves a booking-form submission for staff before the bot answers it: the
 * enquiry (stay, guest, child ages, requests) and the lead's contact details.
 * The bot's turn later merges the same slots, which changes nothing, so the
 * enquiry is complete even when no reply can be sent (closed 24h window).
 */
@Injectable()
export class BookingFormRecorder {
  private readonly logger = new Logger(BookingFormRecorder.name);

  constructor(
    private readonly bookings: BookingService,
    private readonly inquiries: InquiryRepository,
    private readonly leads: LeadRepository,
  ) {}

  async record(hotel: Hotel, conversation: Conversation, form: BookingForm): Promise<void> {
    const capture = await this.bookings.capture({
      hotel,
      conversation,
      slots: formSlots(form),
      intent: 'booking',
      today: todayIn(hotel.timezone),
    });

    if (capture) {
      await this.inquiries.setFormDetails(capture.inquiryId, {
        guest: { name: form.guestName, phone: form.phone, email: form.email },
        childAges: form.childAges,
        specialRequests: form.specialRequests,
      });
    } else {
      this.logger.warn(`Booking form for ${conversation.id} recorded no enquiry.`);
    }

    // capture() links the lead on the conversation when it had none (web chat).
    const leadId =
      conversation.leadId ?? (await this.leads.findByConversation(conversation.id))?.id;
    if (!leadId) return;
    const lead = await this.leads.findById(leadId);
    await this.leads.update(leadId, {
      name: form.guestName,
      email: form.email,
      // WhatsApp's own number stays the lead's phone; the form's goes on the enquiry.
      ...(lead?.phone ? {} : { phone: form.phone }),
      lastActivityAt: new Date(),
    });
  }
}
