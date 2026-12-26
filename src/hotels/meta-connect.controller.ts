import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  BadRequestException,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel, Prisma } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { MetaConnectService, WEBHOOK_FIELD_NAME } from './meta-connect.service';

/**
 * Connect a hotel's WhatsApp number or Instagram account to the Meta app,
 * check the connection, and register the app webhook. Platform admins only.
 * Tokens are accepted, verified with Meta and stored encrypted; they are
 * never returned or written to the audit log.
 */

const token = z.string().trim().min(20).max(4_000).nullish();
const metaId = z
  .string()
  .trim()
  .regex(/^\d{5,25}$/, 'Ids from Meta are digits only.');

const whatsappSchema = z
  .object({ token, phoneNumberId: metaId, businessAccountId: metaId.nullish() })
  .strict();
const instagramSchema = z.object({ token, accountId: metaId.nullish() }).strict();
const webhookSchema = z
  .object({
    callbackUrl: z.string().trim().max(500).nullish(),
    /** Events to subscribe; left out, what Meta has plus what this business uses. */
    fields: z.array(z.string().regex(WEBHOOK_FIELD_NAME)).max(100).nullish(),
  })
  .strict();

@Controller('api/admin/hotels/:slug/channels')
@RequirePermission('platform:manage')
@HotelScoped()
export class MetaConnectController {
  constructor(
    private readonly meta: MetaConnectService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get('whatsapp/status')
  @Header('Cache-Control', 'no-store')
  whatsappStatus(@CurrentHotel() hotel: Hotel) {
    return this.meta.whatsAppStatus(hotel);
  }

  @Post('whatsapp/connect')
  @HttpCode(200)
  async connectWhatsApp(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(whatsappSchema, 'connection')) body: z.infer<typeof whatsappSchema>,
  ) {
    const connection = await this.meta.connectWhatsApp(hotel, body);
    await this.record(hotel, actor, 'channels.whatsapp.connect', {
      phoneNumberId: body.phoneNumberId,
      tokenReplaced: Boolean(body.token),
      ok: connection.ok,
    });
    return connection;
  }

  @Get('instagram/status')
  @Header('Cache-Control', 'no-store')
  instagramStatus(@CurrentHotel() hotel: Hotel) {
    return this.meta.instagramStatus(hotel);
  }

  @Post('instagram/connect')
  @HttpCode(200)
  async connectInstagram(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(instagramSchema, 'connection')) body: z.infer<typeof instagramSchema>,
  ) {
    const connection = await this.meta.connectInstagram(hotel, body);
    if (!connection.choices) {
      await this.record(hotel, actor, 'channels.instagram.connect', {
        accountId: connection.account?.id ?? null,
        tokenReplaced: Boolean(body.token),
        ok: connection.ok,
      });
    }
    return connection;
  }

  /** Registers the Meta app's webhook for a channel; this affects every hotel on that app. */
  @Post(':channel/webhook')
  @HttpCode(200)
  async registerWebhook(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('channel') channel: string,
    @Body(new ZodPipe(webhookSchema, 'webhook')) body: z.infer<typeof webhookSchema>,
  ) {
    if (channel !== 'whatsapp' && channel !== 'instagram') {
      throw new BadRequestException('Unknown channel.');
    }
    const check = await this.meta.registerWebhook(hotel, channel, body.callbackUrl, body.fields);
    await this.record(hotel, actor, `channels.${channel}.webhook`, {
      callbackUrl: check.value ?? null,
      fields: check.fields ?? null,
    });
    return check;
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    metadata: Record<string, unknown>,
  ) {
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
