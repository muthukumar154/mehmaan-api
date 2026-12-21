import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { auth } from '../auth/auth';
import { CurrentActor } from '../auth/current-user.decorator';
import { RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { HOTEL_DEFAULTS } from '../hotels/hotel-defaults';
import { INDUSTRIES } from '../hotels/industry';
import { toPublicHotel } from '../hotels/hotels.controller';
import { ConversationRepository } from '../prisma/mongo/repositories/conversation.repository';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import {
  AuditLogRepository,
  DemoRequestRepository,
} from '../prisma/mongo/repositories/ops.repository';
import {
  MemberRepository,
  OrganizationRepository,
  UserRepository,
} from '../prisma/mongo/repositories/organization.repository';

const createHotelSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/, 'Use 3–50 lowercase letters, digits or dashes.'),
  /** Fixed at creation: changing it later would strand bookings or orders. */
  industry: z.enum(INDUSTRIES).default('hotel'),
  timezone: z.string().trim().min(3).max(64).default('Asia/Kolkata'),
  city: z.string().trim().max(100).optional(),
  owner: z.object({
    email: z.string().trim().toLowerCase().email(),
    name: z.string().trim().min(1).max(120).optional(),
    /** Required only when the owner has no account yet. */
    password: z.string().min(8).max(128).optional(),
  }),
});

const demoStatusSchema = z.object({ status: z.enum(['new', 'contacted', 'won', 'closed']) });

/** Platform console: every hotel, onboarding new ones, and demo requests. */
@Controller('api/admin')
@RequirePermission('platform:manage')
export class AdminController {
  constructor(
    private readonly hotels: HotelRepository,
    private readonly organizations: OrganizationRepository,
    private readonly members: MemberRepository,
    private readonly users: UserRepository,
    private readonly conversations: ConversationRepository,
    private readonly demoRequests: DemoRequestRepository,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get('overview')
  async overview() {
    const [hotels, users, newDemoRequests] = await Promise.all([
      this.hotels.list({ take: 500 }),
      this.users.count(),
      this.demoRequests.countNew(),
    ]);
    const rows = await Promise.all(
      hotels.map(async (hotel) => ({
        ...toPublicHotel(hotel),
        conversations: await this.conversations.countForHotel(hotel.id),
        members: await this.members.countByOrg(hotel.organizationId),
      })),
    );
    return {
      totals: {
        hotels: hotels.length,
        activeHotels: hotels.filter((hotel) => hotel.status === 'active').length,
        users,
        conversations: rows.reduce((sum, row) => sum + row.conversations, 0),
        newDemoRequests,
      },
      hotels: rows,
    };
  }

  @Post('hotels')
  async createHotel(@CurrentActor() actor: Actor, @Body() body: unknown) {
    const parsed = createHotelSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Check the form.');
    }
    const input = parsed.data;

    if (await this.hotels.findBySlug(input.slug)) {
      throw new ConflictException({ code: 'slug_taken', message: 'That address is taken.' });
    }

    let owner = await this.users.findByEmail(input.owner.email);
    let createdAccount = false;
    if (!owner) {
      if (!input.owner.password) {
        throw new BadRequestException({
          code: 'password_required',
          message: 'The owner has no account yet. Set a temporary password.',
        });
      }
      await auth.api.signUpEmail({
        body: {
          email: input.owner.email,
          password: input.owner.password,
          name: input.owner.name ?? input.owner.email,
        },
      });
      owner = await this.users.findByEmail(input.owner.email);
      createdAccount = true;
    }
    if (!owner) throw new BadRequestException('Could not create the owner account.');

    const organization = await this.organizations.create({
      id: randomUUID().replace(/-/g, ''),
      name: input.name,
      slug: input.slug,
    });
    const hotel = await this.hotels.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      slug: input.slug,
      name: input.name,
      industry: input.industry,
      timezone: input.timezone,
      ...HOTEL_DEFAULTS,
      address: { ...HOTEL_DEFAULTS.address, city: input.city || null },
    });
    await this.members.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: organization.id,
      userId: owner.id,
      role: 'owner',
    });
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'hotel.create',
      targetType: 'hotel',
      targetId: hotel.id,
      metadata: { ownerEmail: owner.email, createdAccount, industry: input.industry },
    });

    return { hotel: toPublicHotel(hotel), createdAccount };
  }

  @Get('demo-requests')
  async listDemoRequests() {
    const requests = await this.demoRequests.list({ take: 200 });
    return { requests };
  }

  @Patch('demo-requests/:id')
  async updateDemoRequest(@Param('id') id: string, @Body() body: unknown) {
    const parsed = demoStatusSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);
    const request = await this.demoRequests.findById(id);
    if (!request) throw new NotFoundException('Request not found.');
    return { request: await this.demoRequests.setStatus(id, parsed.data.status) };
  }
}
