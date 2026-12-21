import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { PRODUCT_LIMITS } from '../products/products.service';
import { InstagramPostImportService, POST_SAVE_LIMIT } from './post-import.service';

const mediaId = z.string().regex(/^\d{5,30}$/, 'Not an Instagram post.');
const fileId = z.string().regex(/^[a-f0-9]{32}$/);
const typeId = z.string().regex(/^[a-z0-9_]{2,40}$/);
const paise = z.number().int().min(100).max(100_000_000);

const listSchema = z.object({ after: z.string().max(500).optional() });
const readSchema = z.object({ useAi: z.boolean().default(true) }).strict();

const post = z
  .object({
    mediaId,
    permalink: z.string().url().max(500).nullable(),
    mediaType: z.string().max(30),
    photoFileIds: z.array(fileId).max(PRODUCT_LIMITS.photos),
    photoColours: z
      .array(z.object({ fileId, colour: z.string().trim().min(1).max(40) }).strict())
      .max(PRODUCT_LIMITS.photos),
  })
  .strict();

const variant = z
  .object({
    colour: z.string().max(40),
    size: z.string().trim().min(1).max(20),
    inStock: z.boolean().optional(),
    count: z.number().int().min(0).max(9_999).nullable().optional(),
  })
  .strict();

const saveSchema = z
  .object({
    create: z
      .array(
        z
          .object({
            item: z
              .object({
                isNew: z.literal(true),
                code: z.string().trim().min(1).max(24),
                type: typeId,
                name: z.string().trim().min(2).max(80),
                description: z.string().trim().max(1_000).nullable(),
                price: paise,
                offerPrice: paise.nullable(),
                attributes: z.record(z.string().max(40), z.string().max(80)),
                variants: z
                  .array(variant)
                  .min(1, 'Add at least one size.')
                  .max(PRODUCT_LIMITS.variants),
              })
              .strict(),
            post,
          })
          .strict(),
      )
      .max(POST_SAVE_LIMIT),
    link: z
      .array(z.object({ productId: z.string().min(1).max(64), post }).strict())
      .max(POST_SAVE_LIMIT),
  })
  .strict()
  .refine((body) => body.create.length + body.link.length > 0, 'Pick at least one post.');

/** "Import from Instagram" on the Products page. Owners only. */
@Controller('api/hotels/:slug/products/instagram')
@HotelScoped()
@ForIndustry('retail')
export class InstagramImportController {
  constructor(
    private readonly imports: InstagramPostImportService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get('posts')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:manage')
  list(
    @CurrentHotel() shop: Hotel,
    @Query(new ZodPipe(listSchema, 'page')) query: z.infer<typeof listSchema>,
  ) {
    return this.imports.list(shop, query.after ?? null);
  }

  /** Copies the post's photos and reads it. Saves no product. */
  @Post('posts/:mediaId/read')
  @HttpCode(200)
  @RequirePermission('product:manage')
  read(
    @CurrentHotel() shop: Hotel,
    @Param('mediaId', new ZodPipe(mediaId, 'post')) id: string,
    @Body(new ZodPipe(readSchema, 'read')) body: z.infer<typeof readSchema>,
  ) {
    return this.imports.read(shop, id, body.useAi);
  }

  @Post('save')
  @HttpCode(200)
  @RequirePermission('product:manage')
  async save(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(saveSchema, 'posts')) body: z.infer<typeof saveSchema>,
  ) {
    const results = await this.imports.save(shop, body);
    const count = (status: string) => results.filter((result) => result.status === status).length;
    await this.record(shop, actor, 'product.instagram_import', shop.id, {
      created: count('created'),
      linked: count('linked'),
      failed: count('failed'),
      posts: results.map((result) => result.mediaId).slice(0, 50),
    });
    return { results };
  }

  @Get('linked/:productId')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:read')
  linked(@CurrentHotel() shop: Hotel, @Param('productId') productId: string) {
    return this.imports.forProduct(shop, productId);
  }

  @Delete('posts/:mediaId/link')
  @RequirePermission('product:manage')
  async unlink(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('mediaId', new ZodPipe(mediaId, 'post')) id: string,
  ) {
    await this.imports.unlink(shop, id);
    await this.record(shop, actor, 'product.instagram_unlink', id, { mediaId: id });
    return { ok: true };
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
      targetType: 'product',
      targetId,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
