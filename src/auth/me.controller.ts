import { Controller, Get } from '@nestjs/common';
import { CurrentActor, CurrentUser } from './current-user.decorator';
import type { Actor } from './policy';
import type { AuthenticatedUser } from './request-context';
import { industryOf, type Industry } from '../hotels/industry';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';

interface MeHotel {
  id: string;
  slug: string;
  name: string;
  status: string;
  /** Which product the business runs; each web app shows only its own. */
  industry: Industry;
  role: string | null;
  /** The hotel takes bookings through our own engine (provider "direct"). */
  bookingEngine: boolean;
}

/** Who am I, and which hotels may I act on? */
@Controller('api/me')
export class MeController {
  constructor(private readonly hotels: HotelRepository) {}

  @Get()
  async me(@CurrentUser() user: AuthenticatedUser, @CurrentActor() actor: Actor) {
    const hotels = actor.platformAdmin
      ? await this.hotels.list()
      : await this.hotels.findByIds(actor.memberships.map((membership) => membership.hotelId));

    const roleByHotel = new Map(actor.memberships.map((m) => [m.hotelId, m.role]));

    return {
      user: { id: user.id, email: user.email, name: user.name },
      platformAdmin: actor.platformAdmin,
      hotels: hotels.map<MeHotel>((hotel) => ({
        id: hotel.id,
        slug: hotel.slug,
        name: hotel.name,
        status: hotel.status,
        industry: industryOf(hotel),
        role: roleByHotel.get(hotel.id) ?? (actor.platformAdmin ? 'platform_admin' : null),
        bookingEngine: hotel.provider.type === 'direct',
      })),
    };
  }
}
