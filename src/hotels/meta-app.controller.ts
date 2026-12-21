import { BadRequestException, Body, Controller, Delete, Get, Header, Put } from '@nestjs/common';
import { z } from 'zod';
import type { Hotel } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { MetaAppService } from './meta-app.service';
import { MetaConnectService } from './meta-connect.service';

const metaAppSchema = z
  .object({
    appId: z
      .string()
      .trim()
      .regex(/^\d{5,25}$/, 'The app id is digits only.'),
    appSecret: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{16,128}$/, 'Paste the app secret exactly as Meta shows it.'),
  })
  .strict();

/**
 * A business's own Meta app id and secret. The pair is checked with Meta before
 * it replaces a working one; the secret is never returned or audit-logged.
 * Owners set their own; platform admins can do it for them.
 */
@Controller('api/hotels/:slug/meta-app')
@RequirePermission('hotel:manage')
@HotelScoped()
export class MetaAppController {
  constructor(
    private readonly app: MetaAppService,
    private readonly meta: MetaConnectService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  status(@CurrentHotel() hotel: Hotel) {
    return this.app.status(hotel.id);
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  async set(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(metaAppSchema, 'Meta app')) body: z.infer<typeof metaAppSchema>,
  ) {
    const credentials = { id: body.appId, secret: body.appSecret };
    const name = await this.meta.verifyApp(credentials);
    try {
      await this.app.set(hotel.id, credentials);
    } catch (error) {
      throw new BadRequestException(`Could not store the app secret: ${(error as Error).message}`);
    }
    await this.record(hotel, actor, 'meta_app.set', body.appId);
    return { ...(await this.app.status(hotel.id)), name };
  }

  /** Back to the app in the server's env, if any. */
  @Delete()
  @Header('Cache-Control', 'no-store')
  async clear(@CurrentHotel() hotel: Hotel, @CurrentActor() actor: Actor) {
    const { appId } = await this.app.status(hotel.id);
    await this.app.clear(hotel.id);
    await this.record(hotel, actor, 'meta_app.clear', appId);
    return this.app.status(hotel.id);
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    appId: string | null,
  ): Promise<void> {
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType: 'hotel',
      targetId: hotel.id,
      metadata: { appId },
    });
  }
}
