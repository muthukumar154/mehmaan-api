import { Controller, Get } from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';

type PublicHotel = ReturnType<typeof toPublicHotel>;

function toPublicHotel(hotel: Hotel) {
  return {
    id: hotel.id,
    slug: hotel.slug,
    name: hotel.name,
    timezone: hotel.timezone,
    status: hotel.status,
    address: hotel.address,
    contact: hotel.contact,
    persona: hotel.persona,
    provider: {
      type: hotel.provider.type,
      showPrices: hotel.provider.showPrices,
    },
    channel: {
      whatsappEnabled: hotel.channel.whatsappEnabled,
      whatsappDisplayName: hotel.channel.whatsappDisplayName,
      flowEnabled: hotel.channel.flowEnabled,
    },
    kbVersion: hotel.kbVersion,
    lastIngestedAt: hotel.lastIngestedAt,
    createdAt: hotel.createdAt,
  };
}

@Controller('api/hotels')
export class HotelsController {
  constructor(private readonly hotels: HotelRepository) {}

  /** Scoped by the actor: platform admins see every hotel, others see theirs. */
  @Get()
  @RequirePermission('hotel:read')
  async list(@CurrentActor() actor: Actor) {
    const hotels = actor.platformAdmin
      ? await this.hotels.list()
      : await this.hotels.findByIds(actor.memberships.map((membership) => membership.hotelId));

    return { hotels: hotels.map(toPublicHotel) };
  }

  @Get(':slug')
  @RequirePermission('hotel:read')
  @HotelScoped()
  get(@CurrentHotel() hotel: Hotel): { hotel: PublicHotel } {
    return { hotel: toPublicHotel(hotel) };
  }
}
