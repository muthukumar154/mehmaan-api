import { Controller, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import type { Hotel } from '../../generated/prisma-mongo';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { ListingImportService } from './listing-import.service';

const mediaId = z.string().regex(/^\d{1,32}$/, 'Not an Instagram post.');

/** The Listings page's "From Instagram": recent posts, and drafts made from them. */
@Controller('api/hotels/:slug/realty/instagram')
@HotelScoped()
@ForIndustry('realty')
export class ListingImportController {
  constructor(
    private readonly imports: ListingImportService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get('posts')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('listing:manage')
  posts(@CurrentHotel() shop: Hotel) {
    return this.imports.recent(shop);
  }

  /** New posts since the last check, now (the server also checks every 15 minutes). */
  @Post('check')
  @HttpCode(200)
  @RequirePermission('listing:manage')
  check(@CurrentHotel() shop: Hotel) {
    return this.imports.check(shop);
  }

  @Post('posts/:mediaId/draft')
  @RequirePermission('listing:manage')
  async draft(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('mediaId', new ZodPipe(mediaId, 'post')) id: string,
  ) {
    const listing = await this.imports.draft(shop, id);
    await this.audit.record({
      hotelId: shop.id,
      actorUserId: actor.userId,
      action: 'listing.instagram_draft',
      targetType: 'listing',
      targetId: listing.id,
      metadata: { mediaId: id, code: listing.code },
    });
    return listing;
  }
}
