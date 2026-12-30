import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Header,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Req,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { Hotel, Prisma } from '../generated/prisma-mongo';
import {
  CONFIDENCE_FLOOR,
  MAX_INSTRUCTIONS_CHARS,
  MODEL_CALLS,
  resolveAgentConfig,
  SPECIALIST_TOKENS,
} from '../agent/orchestrator/agent-config';
import { auth } from '../auth/auth';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { toHeaders } from '../auth/request-context';
import { QuoteService } from '../booking/quote.service';
import { ConfigService } from '../config/config.service';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { UserRepository } from '../prisma/mongo/repositories/organization.repository';
import { HotelSecretService, isSecretKey, type SecretKey } from './hotel-secret.service';
import { toPublicHotel } from './hotels.controller';
import { webhookUrl } from './meta-connect.service';
import { slugSchema } from './slug';

/**
 * Per-hotel configuration for platform administrators: agent, booking
 * provider, channels and credentials, status and activity.
 *
 * Hotel owners never reach these routes (`platform:manage`). Every write is
 * audit-logged, and so is every secret reveal, which also needs the admin's
 * own password and is rate limited.
 */

/** Blank clears it; left out means unchanged, so saving one field keeps the others. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value === undefined ? undefined : value || null));

const META_ID = /^\d{5,25}$/;

/**
 * A Meta id (digits only). Blank/absent means "leave the saved id alone":
 * clearing it would disconnect a channel, and an old client or a stray empty
 * field in a settings save must not do that.
 */
const optionalMetaId = z
  .string()
  .trim()
  .nullish()
  .superRefine((value, ctx) => {
    if (value && !META_ID.test(value)) {
      ctx.addIssue({ code: 'custom', message: 'Ids from Meta are digits only.' });
    }
  })
  .transform((value) => (value ? value : undefined));

const specialistPatch = z
  .object({
    enabled: z.boolean().optional(),
    instructions: z.string().max(MAX_INSTRUCTIONS_CHARS).nullish(),
    maxTokens: z.number().int().min(SPECIALIST_TOKENS.min).max(SPECIALIST_TOKENS.max).nullish(),
  })
  .strict();

const agentSchema = z
  .object({
    orchestrator: z.boolean().optional(),
    maxModelCalls: z.number().int().min(MODEL_CALLS.min).max(MODEL_CALLS.max).optional(),
    confidenceFloor: z.number().min(CONFIDENCE_FLOOR.min).max(CONFIDENCE_FLOOR.max).optional(),
    verifyAnswers: z.boolean().optional(),
    specialists: z
      .object({
        // Info and Escalation cannot be switched off.
        info: specialistPatch.omit({ enabled: true }).optional(),
        escalation: specialistPatch.omit({ enabled: true }).optional(),
        booking: specialistPatch.optional(),
        smalltalk: specialistPatch.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const bookingSchema = z
  .object({
    type: z.enum(['none', 'djubo', 'direct']).optional(),
    defaultRoomId: optionalText(120),
    showPrices: z.boolean().optional(),
  })
  .strict();

export const channelsSchema = z
  .object({
    whatsappEnabled: z.boolean().optional(),
    whatsappPhoneNumberId: optionalMetaId,
    whatsappDisplayName: optionalText(120),
    instagramEnabled: z.boolean().optional(),
    instagramAccountId: optionalMetaId,
    instagramUsername: optionalText(120),
  })
  .strict();

const secretValueSchema = z.object({ value: z.string().trim().min(1).max(4_000) }).strict();
const revealSchema = z.object({ password: z.string().min(1).max(256) }).strict();
const statusSchema = z.object({ status: z.enum(['active', 'paused']) }).strict();
const changeSlugSchema = z.object({ slug: slugSchema }).strict();

const REVEAL_LIMIT = 5;
const REVEAL_WINDOW_MS = 10 * 60_000;

@Controller('api/admin/hotels/:slug')
@RequirePermission('platform:manage')
@HotelScoped()
export class PlatformHotelsController {
  /** Failed and successful reveal attempts per admin, newest last. */
  private readonly revealAttempts = new Map<string, number[]>();

  constructor(
    private readonly hotels: HotelRepository,
    private readonly secrets: HotelSecretService,
    private readonly quotes: QuoteService,
    private readonly audit: AuditLogRepository,
    private readonly users: UserRepository,
    private readonly config: ConfigService,
  ) {}

  @Get('config')
  @Header('Cache-Control', 'no-store')
  async getConfig(@CurrentHotel() hotel: Hotel) {
    return this.view(hotel);
  }

  @Patch('agent')
  async updateAgent(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const input = parse(agentSchema, body);
    const current = hotel.agent ?? null;
    const specialists = { ...(current?.specialists ?? {}) } as Record<
      string,
      { enabled: boolean; instructions: string | null; maxTokens: number | null }
    >;
    for (const [id, patch] of Object.entries(input.specialists ?? {})) {
      if (!patch) continue;
      const previous = specialists[id] ?? { enabled: true, instructions: null, maxTokens: null };
      specialists[id] = {
        enabled: ('enabled' in patch ? patch.enabled : undefined) ?? previous.enabled,
        instructions:
          patch.instructions === undefined
            ? previous.instructions
            : patch.instructions?.trim() || null,
        maxTokens: patch.maxTokens === undefined ? previous.maxTokens : (patch.maxTokens ?? null),
      };
    }

    const updated = await this.hotels.update(hotel.id, {
      agent: {
        orchestrator: input.orchestrator ?? current?.orchestrator ?? false,
        maxModelCalls: input.maxModelCalls ?? current?.maxModelCalls ?? null,
        confidenceFloor: input.confidenceFloor ?? current?.confidenceFloor ?? null,
        verifyAnswers: input.verifyAnswers ?? current?.verifyAnswers ?? true,
        specialists: specialists,
      },
    });
    await this.record(hotel, actor, 'agent.update', { fields: describe(input) });
    return this.view(updated);
  }

  @Patch('booking')
  @ForIndustry('hotel')
  async updateBooking(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const input = parse(bookingSchema, body);
    const updated = await this.hotels.update(hotel.id, {
      provider: {
        type: input.type ?? hotel.provider.type,
        defaultRoomId:
          input.defaultRoomId === undefined ? hotel.provider.defaultRoomId : input.defaultRoomId,
        showPrices: input.showPrices ?? hotel.provider.showPrices,
      },
    });
    await this.record(hotel, actor, 'booking.update', { fields: Object.keys(input) });
    return this.view(updated);
  }

  @Patch('channels')
  async updateChannels(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const input = parse(channelsSchema, body);

    // A channel id routes inbound webhooks to exactly one hotel.
    if (input.whatsappPhoneNumberId) {
      const owner = await this.hotels.findIdByChannelField(
        'channel.whatsappPhoneNumberId',
        input.whatsappPhoneNumberId,
      );
      if (owner && owner !== hotel.id) {
        throw new ConflictException({
          code: 'channel_taken',
          message: 'That WhatsApp phone number id belongs to another hotel.',
        });
      }
    }
    if (input.instagramAccountId) {
      const owner = await this.hotels.findIdByChannelField(
        'channel.instagramAccountId',
        input.instagramAccountId,
      );
      if (owner && owner !== hotel.id) {
        throw new ConflictException({
          code: 'channel_taken',
          message: 'That Instagram account id belongs to another hotel.',
        });
      }
    }

    const next = { ...hotel.channel };
    const fields: string[] = [];
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      (next as Record<string, unknown>)[key] = value;
      fields.push(key);
    }
    const updated = await this.hotels.update(hotel.id, { channel: next });
    await this.record(hotel, actor, 'channels.update', { fields });
    return this.view(updated);
  }

  @Put('secrets/:key')
  async setSecret(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('key') key: string,
    @Body() body: unknown,
  ) {
    const secretKey = this.secretKey(key);
    const { value } = parse(secretValueSchema, body);
    try {
      await this.secrets.setValue(hotel.id, secretKey, value);
    } catch (error) {
      throw new BadRequestException(`Could not store the credential: ${(error as Error).message}`);
    }
    await this.record(hotel, actor, 'secret.set', { key: secretKey });
    return this.view(hotel);
  }

  @Delete('secrets/:key')
  async clearSecret(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('key') key: string,
  ) {
    const secretKey = this.secretKey(key);
    await this.secrets.clearValue(hotel.id, secretKey);
    await this.record(hotel, actor, 'secret.clear', { key: secretKey });
    return this.view(hotel);
  }

  @Post('secrets/:key/reveal')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async revealSecret(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('key') key: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<{ key: SecretKey; value: string }> {
    const secretKey = this.secretKey(key);
    const { password } = parse(revealSchema, body);
    this.takeRevealAttempt(actor.userId);

    const verified = await verifyPassword(request, password);
    if (!verified) {
      await this.record(hotel, actor, 'secret.reveal_denied', { key: secretKey });
      // 403, not 401: the web client treats 401 as an expired session and signs out.
      throw new ForbiddenException({ code: 'wrong_password', message: 'Wrong password.' });
    }

    let value: string | null;
    try {
      value = await this.secrets.reveal(hotel.id, secretKey);
    } catch {
      throw new BadRequestException({
        code: 'unreadable',
        message: 'This credential cannot be decrypted with the current key. Replace it.',
      });
    }
    if (!value) throw new NotFoundException('That credential is not set.');

    await this.record(hotel, actor, 'secret.reveal', { key: secretKey });
    return { key: secretKey, value };
  }

  @Patch('status')
  async updateStatus(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const { status } = parse(statusSchema, body);
    const updated = await this.hotels.update(hotel.id, { status });
    await this.record(hotel, actor, 'hotel.status', { from: hotel.status, to: status });
    return this.view(updated);
  }

  /**
   * Changes the business's address. Renaming never does this. The old address keeps
   * resolving, so widget links already on websites still work.
   */
  @Patch('slug')
  async changeSlug(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ) {
    const { slug } = parse(changeSlugSchema, body);
    if (slug === hotel.slug) return this.view(hotel);
    const holder = await this.hotels.findBySlug(slug);
    if (holder && holder.id !== hotel.id) {
      throw new ConflictException({ code: 'slug_taken', message: 'That address is taken.' });
    }
    const updated = await this.hotels.changeSlug(hotel, slug).catch((error: unknown) => {
      // Another business (or auth organization) took it in the meantime.
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException({ code: 'slug_taken', message: 'That address is taken.' });
      }
      throw error;
    });
    await this.record(hotel, actor, 'hotel.slug', { from: hotel.slug, to: slug });
    return this.view(updated);
  }

  @Get('activity')
  @Header('Cache-Control', 'no-store')
  async activity(@CurrentHotel() hotel: Hotel) {
    const entries = await this.audit.listForHotel(hotel.id, 100);
    const actorIds = [...new Set(entries.map((entry) => entry.actorUserId).filter(Boolean))];
    const users = await this.users.findByIds(actorIds as string[]);
    const emails = new Map(users.map((user) => [user.id, user.email]));
    return {
      entries: entries.map((entry) => ({
        id: entry.id,
        action: entry.action,
        actor: entry.actorUserId ? (emails.get(entry.actorUserId) ?? 'unknown user') : 'system',
        metadata: entry.metadata ?? null,
        createdAt: entry.createdAt,
      })),
    };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private async view(hotel: Hotel) {
    const base = this.config.appBaseUrl.replace(/\/+$/, '');
    return {
      hotel: toPublicHotel(hotel),
      agent: resolveAgentConfig(hotel),
      booking: {
        type: hotel.provider.type,
        defaultRoomId: hotel.provider.defaultRoomId ?? null,
        showPrices: hotel.provider.showPrices,
        djuboAvailable: this.quotes.djuboAvailable,
      },
      channels: {
        whatsappEnabled: hotel.channel.whatsappEnabled,
        whatsappPhoneNumberId: hotel.channel.whatsappPhoneNumberId ?? null,
        whatsappDisplayName: hotel.channel.whatsappDisplayName ?? null,
        instagramEnabled: hotel.channel.instagramEnabled,
        instagramAccountId: hotel.channel.instagramAccountId ?? null,
        instagramUsername: hotel.channel.instagramUsername ?? null,
        webhooks: {
          whatsapp: webhookUrl(base, 'whatsapp', hotel.slug),
          instagram: webhookUrl(base, 'instagram', hotel.slug),
        },
      },
      secrets: await this.secrets.status(hotel.id),
      encryptionConfigured: Boolean(this.config.hotelConfigEncryptionKey),
    };
  }

  private secretKey(key: string): SecretKey {
    if (!isSecretKey(key)) throw new NotFoundException('Unknown credential.');
    return key;
  }

  private takeRevealAttempt(userId: string): void {
    const now = Date.now();
    const recent = (this.revealAttempts.get(userId) ?? []).filter(
      (at) => now - at < REVEAL_WINDOW_MS,
    );
    if (recent.length >= REVEAL_LIMIT) {
      throw new HttpException(
        {
          code: 'reveal_rate_limited',
          message: 'Too many reveal attempts. Try again in a few minutes.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.revealAttempts.set(userId, recent);
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType: 'hotel',
      targetId: hotel.id,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}

/** Checks the signed-in admin's own password with Better Auth. */
export async function verifyPassword(request: Request, password: string): Promise<boolean> {
  try {
    const result = await auth.api.verifyPassword({
      headers: toHeaders(request),
      body: { password },
    });
    return Boolean((result as { status?: boolean } | null)?.status);
  } catch {
    return false;
  }
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(
      issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid input.',
    );
  }
  return parsed.data;
}

/** Field paths changed, for the audit log. Instruction text itself is not logged. */
function describe(input: z.infer<typeof agentSchema>): string[] {
  const fields = Object.keys(input).filter((key) => key !== 'specialists');
  for (const [id, patch] of Object.entries(input.specialists ?? {})) {
    for (const key of Object.keys(patch ?? {})) fields.push(`specialists.${id}.${key}`);
  }
  return fields;
}
