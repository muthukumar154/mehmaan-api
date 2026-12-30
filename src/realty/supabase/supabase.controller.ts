import { Body, Controller, Delete, Get, Header, HttpCode, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { ListingSyncService } from './listing-sync.service';
import { mappingSchema } from './mapping';

/** Exported for tests. */
export const connectionSchema = z
  .object({
    url: z.string().trim().min(10).max(200),
    table: z.string().trim().min(1).max(63),
    /** Empty: keep the key already saved. */
    key: z.string().trim().max(2_000).nullish(),
  })
  .strict();
const previewSchema = z.object({ mapping: mappingSchema }).strict();
const saveSchema = z
  .object({ mapping: mappingSchema, idColumn: z.string().trim().min(1).max(63) })
  .strict();

/**
 * Listings kept in step with the client's own Supabase table. The key is
 * write-only here: it is saved encrypted and never sent back.
 */
@Controller('api/hotels/:slug/realty/supabase')
@HotelScoped()
@ForIndustry('realty')
export class SupabaseController {
  constructor(
    private readonly sync: ListingSyncService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('listing:manage')
  status(@CurrentHotel() shop: Hotel) {
    return this.sync.statusOf(shop);
  }

  @Put('connection')
  @RequirePermission('listing:manage')
  async connect(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(connectionSchema, 'connection')) body: z.infer<typeof connectionSchema>,
  ) {
    const status = await this.sync.connect(shop, { ...body, key: body.key ?? null });
    await this.record(shop, actor, 'listing.supabase.connect', {
      url: status.url,
      table: status.table,
      newKey: Boolean(body.key),
    });
    return status;
  }

  @Get('columns')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('listing:manage')
  columns(@CurrentHotel() shop: Hotel) {
    return this.sync.columns(shop);
  }

  @Post('preview')
  @HttpCode(200)
  @RequirePermission('listing:manage')
  preview(
    @CurrentHotel() shop: Hotel,
    @Body(new ZodPipe(previewSchema, 'mapping')) body: z.infer<typeof previewSchema>,
  ) {
    return this.sync.preview(shop, body.mapping);
  }

  @Put('mapping')
  @RequirePermission('listing:manage')
  async saveMapping(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(saveSchema, 'mapping')) body: z.infer<typeof saveSchema>,
  ) {
    const status = await this.sync.saveMapping(shop, body);
    await this.record(shop, actor, 'listing.supabase.mapping', {
      idColumn: body.idColumn,
      fields: Object.keys(body.mapping),
    });
    return status;
  }

  @Post('sync')
  @HttpCode(200)
  @RequirePermission('listing:manage')
  async syncNow(@CurrentHotel() shop: Hotel, @CurrentActor() actor: Actor) {
    const result = await this.sync.sync(shop);
    await this.record(shop, actor, 'listing.supabase.sync', {
      ...result,
      problems: result.problems.length,
    });
    return result;
  }

  @Delete('connection')
  @HttpCode(200)
  @RequirePermission('listing:manage')
  async disconnect(@CurrentHotel() shop: Hotel, @CurrentActor() actor: Actor) {
    await this.sync.disconnect(shop);
    await this.record(shop, actor, 'listing.supabase.disconnect', {});
    return { ok: true };
  }

  private async record(
    shop: Hotel,
    actor: Actor,
    action: string,
    metadata: Record<string, unknown>,
  ) {
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action,
      targetType: 'hotel',
      targetId: shop.id,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
