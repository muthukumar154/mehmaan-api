import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Hotel } from '../../generated/prisma-mongo';
import { HotelRepository } from '../../prisma/mongo/repositories/hotel.repository';
import { MemberRepository } from '../../prisma/mongo/repositories/organization.repository';
import { industryOf, type Industry } from '../../hotels/industry';
import {
  HOTEL_SCOPED_KEY,
  INDUSTRY_KEY,
  IS_PUBLIC_KEY,
  REQUIRE_PERMISSION_KEY,
} from '../decorators';
import {
  actorCan,
  buildActor,
  normalizeHotelRole,
  permissionsForRole,
  type ActorMembership,
  type Permission,
} from '../policy';

/**
 * Authorizes the authenticated actor. With @HotelScoped() it resolves `:slug`,
 * builds the actor's hotel memberships and checks the permission against that
 * hotel; without it, platform-wide routes only need one membership that grants
 * the permission somewhere.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly hotels: HotelRepository,
    private readonly members: MemberRepository,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const user = request.authUser;
    if (!user) throw new ForbiddenException('Authentication required.');

    const memberships = await this.members.findByUser(user.id);
    const hotels = await this.hotels.findByOrganizationIds(
      memberships.map((membership) => membership.organizationId),
    );
    const hotelByOrganization = new Map(hotels.map((hotel) => [hotel.organizationId, hotel]));

    const hotelMemberships: ActorMembership[] = [];
    for (const membership of memberships) {
      const hotel = hotelByOrganization.get(membership.organizationId);
      const role = normalizeHotelRole(membership.role);
      if (hotel && role) hotelMemberships.push({ hotelId: hotel.id, role });
    }

    const actor = buildActor({
      userId: user.id,
      userRole: user.role,
      memberships: hotelMemberships,
    });
    request.actor = actor;

    const required = this.reflector.getAllAndOverride<Permission>(REQUIRE_PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    // Authenticated but no specific permission required (e.g. GET /api/me).
    if (!required) return true;

    const scoped = this.reflector.getAllAndOverride<boolean>(HOTEL_SCOPED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (required === 'platform:manage') {
      if (!actor.platformAdmin) throw new ForbiddenException('Platform administrators only.');
      // Platform routes may still act on one hotel (e.g. /api/admin/hotels/:slug).
      if (scoped) {
        const hotel = await this.resolveHotel(request);
        this.checkIndustry(context, hotel);
        request.hotel = hotel;
      }
      return true;
    }

    if (scoped) {
      const hotel = await this.resolveHotel(request);

      if (!actorCan(actor, required, hotel.id)) {
        throw new ForbiddenException(`Missing permission: ${required}.`);
      }

      // After the permission check, so a stranger cannot learn the industry.
      this.checkIndustry(context, hotel);
      request.hotel = hotel;
      return true;
    }

    if (actor.platformAdmin) return true;

    const allowedSomewhere = actor.memberships.some((membership) =>
      permissionsForRole(membership.role).has(required),
    );
    if (!allowedSomewhere) throw new ForbiddenException(`Missing permission: ${required}.`);
    return true;
  }

  private checkIndustry(context: ExecutionContext, hotel: Hotel): void {
    const industries = this.reflector.getAllAndOverride<Industry[] | Industry | undefined>(
      INDUSTRY_KEY,
      [context.getHandler(), context.getClass()],
    );
    const allowed = industries === undefined ? null : [industries].flat();
    if (allowed && !allowed.includes(industryOf(hotel))) {
      throw new NotFoundException('Not available for this business.');
    }
  }

  private async resolveHotel(request: Request) {
    const slug = readHotelSlug(request);
    if (!slug) throw new BadRequestException('Hotel slug is required for this route.');
    const hotel = await this.hotels.findBySlug(slug);
    if (!hotel) throw new NotFoundException('Hotel not found.');
    return hotel;
  }
}

function readHotelSlug(request: Request): string | undefined {
  const params = request.params as Record<string, string | undefined>;
  return params.slug ?? params.hotelSlug;
}
