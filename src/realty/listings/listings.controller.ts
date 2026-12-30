import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { ConfigService } from '../../config/config.service';
import { checkUpload, safeFileName } from '../../content/files';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { listingInputSchema, type ListingInput, STATUSES } from './listing-types';
import { ListingsService } from './listings.service';

const listingId = z.string().regex(/^[a-f0-9]{32}$/, 'Not a listing.');
const statusSchema = z.object({ status: z.enum(STATUSES) });
const pinSchema = z.object({ url: z.string().trim().min(3).max(2_000) });
const landmarksSchema = z.object({
  landmarks: z
    .array(
      z.object({
        name: z.string().trim().min(2).max(60),
        aliases: z.array(z.string().trim().min(2).max(60)).max(5).default([]),
        url: z.string().trim().min(3).max(2_000),
      }),
    )
    .max(30),
});

/** Listings, map pins and landmarks for a real-estate business. */
@Controller('api/hotels/:slug/realty')
@HotelScoped()
@ForIndustry('realty')
export class ListingsController {
  constructor(
    private readonly listings: ListingsService,
    private readonly files: ContentRepository,
    private readonly config: ConfigService,
    private readonly audit: AuditLogRepository,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get('listings')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('listing:read')
  list(@CurrentHotel() shop: Hotel) {
    return this.listings.list(shop);
  }

  @Get('listings/:id')
  @RequirePermission('listing:read')
  get(@CurrentHotel() shop: Hotel, @Param('id', new ZodPipe(listingId, 'listing')) id: string) {
    return this.listings.get(shop, id);
  }

  @Post('listings')
  @RequirePermission('listing:manage')
  async create(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(listingInputSchema, 'listing')) body: ListingInput,
  ) {
    const listing = await this.listings.create(shop, body);
    await this.record(shop, actor, 'listing.create', listing.id, { code: listing.code });
    return listing;
  }

  @Put('listings/:id')
  @RequirePermission('listing:manage')
  async update(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(listingId, 'listing')) id: string,
    @Body(new ZodPipe(listingInputSchema, 'listing')) body: ListingInput,
  ) {
    const listing = await this.listings.update(shop, id, body);
    await this.record(shop, actor, 'listing.update', id, { code: listing.code });
    return listing;
  }

  @Patch('listings/:id/status')
  @RequirePermission('listing:manage')
  async status(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(listingId, 'listing')) id: string,
    @Body(new ZodPipe(statusSchema, 'status')) body: z.infer<typeof statusSchema>,
  ) {
    const listing = await this.listings.setStatus(shop, id, body.status);
    await this.record(shop, actor, 'listing.status', id, { status: body.status });
    return listing;
  }

  @Delete('listings/:id')
  @HttpCode(204)
  @RequirePermission('listing:manage')
  async remove(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(listingId, 'listing')) id: string,
  ) {
    await this.listings.remove(shop, id);
    await this.record(shop, actor, 'listing.delete', id, {});
  }

  @Post('photos')
  @RequirePermission('listing:manage')
  async uploadPhoto(@CurrentHotel() shop: Hotel, @Req() request: Request) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkUpload(bytes, request.headers['content-type'], ['image']);
    if (!check.ok) throw new BadRequestException(check.error);
    const header = request.headers['x-filename'];
    const name = safeFileName(
      typeof header === 'string' ? header : undefined,
      check.file.extension,
    );
    const file = await this.files.createFile({
      hotelId: shop.id,
      kind: check.file.kind,
      mimeType: check.file.mimeType,
      size: (bytes as Buffer).length,
      originalName: name,
      storageKey: '',
    });
    const storageKey = `${shop.id}/${file.id}.${check.file.extension}`;
    try {
      await this.storage.put(storageKey, bytes as Buffer, check.file.mimeType);
      await this.files.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.files.deleteFile(file.id);
      throw error;
    }
    return { fileId: file.id, url: this.config.mediaUrl(file.id, name) };
  }

  /** Where a pasted Maps link points, before the form is saved. */
  @Post('map-pin')
  @HttpCode(200)
  @RequirePermission('listing:read')
  pin(@Body(new ZodPipe(pinSchema, 'map link')) body: z.infer<typeof pinSchema>) {
    return this.listings.checkPin(body.url);
  }

  @Get('landmarks')
  @RequirePermission('listing:read')
  landmarks(@CurrentHotel() shop: Hotel) {
    return this.listings.landmarks(shop);
  }

  @Put('landmarks')
  @RequirePermission('hotel:manage')
  async saveLandmarks(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(landmarksSchema, 'landmarks')) body: z.infer<typeof landmarksSchema>,
  ) {
    const landmarks = await this.listings.saveLandmarks(shop, body.landmarks);
    await this.record(shop, actor, 'realty.landmarks', shop.id, { count: landmarks.length });
    return landmarks;
  }

  private async record(
    shop: Hotel,
    actor: Actor,
    action: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action,
      targetType: 'listing',
      targetId,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
