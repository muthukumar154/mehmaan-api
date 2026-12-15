import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel } from '../generated/prisma-mongo';
import { auth } from '../auth/auth';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import {
  MemberRepository,
  UserRepository,
} from '../prisma/mongo/repositories/organization.repository';
import { HotelSecretService } from './hotel-secret.service';
import { industryOf } from './industry';

type PublicHotel = ReturnType<typeof toPublicHotel>;

export function toPublicHotel(hotel: Hotel) {
  return {
    id: hotel.id,
    slug: hotel.slug,
    name: hotel.name,
    industry: industryOf(hotel),
    timezone: hotel.timezone,
    status: hotel.status,
    address: hotel.address,
    contact: hotel.contact,
    persona: hotel.persona,
    provider: {
      type: hotel.provider.type,
      showPrices: hotel.provider.showPrices,
    },
    agent: {
      orchestrator: hotel.agent?.orchestrator === true,
    },
    channel: {
      whatsappEnabled: hotel.channel.whatsappEnabled,
      whatsappDisplayName: hotel.channel.whatsappDisplayName,
      instagramEnabled: hotel.channel.instagramEnabled,
      instagramUsername: hotel.channel.instagramUsername ?? null,
    },
    kbVersion: hotel.kbVersion,
    lastIngestedAt: hotel.lastIngestedAt,
    createdAt: hotel.createdAt,
  };
}

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value ? value : null));

const settingsSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    timezone: z.string().trim().min(3).max(64).optional(),
    address: z
      .object({
        line1: optionalText(200),
        line2: optionalText(200),
        city: optionalText(100),
        state: optionalText(100),
        pincode: optionalText(20),
        country: optionalText(100),
        mapsUrl: optionalText(500),
      })
      .optional(),
    contact: z
      .object({
        phone: optionalText(40),
        whatsapp: optionalText(40),
        email: optionalText(200),
        website: optionalText(300),
      })
      .optional(),
    persona: z
      .object({
        agentName: z.string().trim().min(1).max(60).optional(),
        tone: z.string().trim().min(3).max(200).optional(),
        greeting: optionalText(500),
        welcomeEnabled: z.boolean().optional(),
        signOff: optionalText(200),
        useEmoji: z.boolean().optional(),
        defaultLocale: z.enum(['en', 'hi', 'hinglish']).optional(),
      })
      .optional(),
    showPrices: z.boolean().optional(),
  })
  .strict();

const memberSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().min(1).max(120).optional(),
  /** Only used when the person has no account yet. */
  password: z.string().min(8).max(128).optional(),
  role: z.enum(['owner', 'staff']).default('staff'),
});

@Controller('api/hotels')
export class HotelsController {
  constructor(
    private readonly hotels: HotelRepository,
    private readonly members: MemberRepository,
    private readonly users: UserRepository,
    private readonly secrets: HotelSecretService,
    private readonly audit: AuditLogRepository,
  ) {}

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

  /** Owner-editable settings: profile, contact, assistant persona. */
  @Patch(':slug')
  @RequirePermission('hotel:manage')
  @HotelScoped()
  async update(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ): Promise<{ hotel: PublicHotel }> {
    const parsed = settingsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid settings.');
    }
    const input = parsed.data;

    const updated = await this.hotels.update(hotel.id, {
      ...(input.name ? { name: input.name } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
      ...(input.address ? { address: { ...(hotel.address ?? {}), ...input.address } } : {}),
      ...(input.contact ? { contact: { ...(hotel.contact ?? {}), ...input.contact } } : {}),
      ...(input.persona ? { persona: { ...hotel.persona, ...stripUndefined(input.persona) } } : {}),
      ...(input.showPrices === undefined
        ? {}
        : { provider: { ...hotel.provider, showPrices: input.showPrices } }),
    });

    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'hotel.update',
      targetType: 'hotel',
      targetId: hotel.id,
      metadata: { fields: Object.keys(input) },
    });
    return { hotel: toPublicHotel(updated) };
  }

  /** Channel health for the settings page. Never returns a token. */
  @Get(':slug/channels')
  @RequirePermission('hotel:read')
  @HotelScoped()
  async channels(@CurrentHotel() hotel: Hotel) {
    const [whatsapp, instagram] = await Promise.all([
      this.secrets.whatsApp(hotel.id).catch(() => null),
      this.secrets.instagram(hotel.id).catch(() => null),
    ]);
    return {
      whatsapp: {
        enabled: hotel.channel.whatsappEnabled,
        displayName: hotel.channel.whatsappDisplayName,
        phoneNumberId: hotel.channel.whatsappPhoneNumberId,
        credentials: Boolean(whatsapp),
      },
      instagram: {
        enabled: hotel.channel.instagramEnabled,
        username: hotel.channel.instagramUsername ?? null,
        credentials: Boolean(instagram),
        expiresAt: instagram?.expiresAt ?? null,
        neverExpires: instagram?.neverExpires ?? false,
      },
    };
  }

  @Get(':slug/members')
  @RequirePermission('hotel:read')
  @HotelScoped()
  async listMembers(@CurrentHotel() hotel: Hotel) {
    const members = await this.members.listByOrg(hotel.organizationId);
    const users = await this.users.findByIds(members.map((member) => member.userId));
    return {
      members: members.map((member) => {
        const user = users.find((candidate) => candidate.id === member.userId);
        return {
          id: member.id,
          userId: member.userId,
          role: member.role,
          email: user?.email ?? null,
          name: user?.name ?? null,
          createdAt: member.createdAt,
        };
      }),
    };
  }

  /** Adds a teammate: links an existing account, or creates one with a password. */
  @Post(':slug/members')
  @RequirePermission('member:manage')
  @HotelScoped()
  async addMember(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const parsed = memberSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid member.');
    }
    const input = parsed.data;

    let user = await this.users.findByEmail(input.email);
    let created = false;
    if (!user) {
      if (!input.password) {
        throw new BadRequestException({
          code: 'password_required',
          message: 'This person has no account yet. Set a temporary password for them.',
        });
      }
      await auth.api.signUpEmail({
        body: { email: input.email, password: input.password, name: input.name ?? input.email },
      });
      user = await this.users.findByEmail(input.email);
      created = true;
    }
    if (!user) throw new BadRequestException('Could not create the account.');

    const existing = await this.members.findByUserAndOrg(user.id, hotel.organizationId);
    if (existing) {
      throw new ConflictException({ code: 'already_member', message: 'Already on the team.' });
    }

    const member = await this.members.create({
      id: randomUUID().replace(/-/g, ''),
      organizationId: hotel.organizationId,
      userId: user.id,
      role: input.role,
    });
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'member.add',
      targetType: 'member',
      targetId: member.id,
      metadata: { role: input.role, createdAccount: created },
    });
    return {
      member: { id: member.id, role: member.role, email: user.email },
      createdAccount: created,
    };
  }

  @Delete(':slug/members/:id')
  @RequirePermission('member:manage')
  @HotelScoped()
  async removeMember(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const members = await this.members.listByOrg(hotel.organizationId);
    const target = members.find((member) => member.id === id);
    if (!target) throw new NotFoundException('Member not found.');
    if (target.userId === actor.userId) {
      throw new ConflictException({ code: 'self', message: "You can't remove yourself." });
    }
    if (target.role === 'owner' && members.filter((m) => m.role === 'owner').length <= 1) {
      throw new ConflictException({
        code: 'last_owner',
        message: 'A hotel needs at least one owner.',
      });
    }
    await this.members.delete(target.id);
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action: 'member.remove',
      targetType: 'member',
      targetId: target.id,
    });
    return { removed: true };
  }
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
