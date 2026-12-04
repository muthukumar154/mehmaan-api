import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../auth/decorators';
import { ChatRateLimitGuard } from '../agent/chat-rate-limit.guard';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { DemoRequestRepository } from '../prisma/mongo/repositories/ops.repository';

const demoRequestSchema = z.object({
  name: z.string().trim().min(2, 'Tell us your name.').max(120),
  email: z.string().trim().toLowerCase().email('Enter a valid email.'),
  phone: z.string().trim().max(40).optional(),
  hotelName: z.string().trim().min(2, 'Tell us the hotel name.').max(160),
  city: z.string().trim().max(100).optional(),
  rooms: z.coerce.number().int().min(1).max(5_000).optional(),
  message: z.string().trim().max(2_000).optional(),
  // Honeypot: real people never see or fill this field.
  website: z.string().max(0).optional(),
});

/** Routes with no session: the chat widget and the marketing site. */
@Controller('api/public')
export class PublicController {
  constructor(
    private readonly hotels: HotelRepository,
    private readonly demoRequests: DemoRequestRepository,
  ) {}

  /** What the chat widget shows before the first message. No private fields. */
  @Get('hotels/:slug')
  @Public()
  async hotel(@Param('slug') slug: string) {
    const hotel = await this.hotels.findBySlug(slug);
    if (!hotel || hotel.status !== 'active') throw new NotFoundException('Hotel not found.');
    return {
      hotel: {
        slug: hotel.slug,
        name: hotel.name,
        agentName: hotel.persona.agentName,
        greeting: hotel.persona.greeting,
        city: hotel.address?.city ?? null,
        // Public contact, offered when the bot hands a website chat to staff.
        phone: hotel.contact?.whatsapp ?? hotel.contact?.phone ?? null,
      },
    };
  }

  @Post('demo-requests')
  @Public()
  @UseGuards(ChatRateLimitGuard)
  async requestDemo(@Body() body: unknown) {
    const parsed = demoRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Check the form.');
    }
    const { website: _honeypot, ...input } = parsed.data;
    void _honeypot;
    await this.demoRequests.create({
      name: input.name,
      email: input.email,
      phone: input.phone || null,
      hotelName: input.hotelName,
      city: input.city || null,
      rooms: input.rooms ?? null,
      message: input.message || null,
    });
    return { received: true };
  }
}
