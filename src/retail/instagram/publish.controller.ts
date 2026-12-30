import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { CAPTION_MAX } from './publish-rules';
import { InstagramPublishService } from './publish.service';

const fileId = z.string().regex(/^[a-f0-9]{32}$/);
const postId = z.string().regex(/^[a-f0-9]{32}$/, 'Not a post.');
const when = z.coerce.date();

const listSchema = z.object({
  tab: z.enum(['scheduled', 'published', 'failed']).default('scheduled'),
});

/** From a product's or a listing's facts, or from the photo alone: exactly one of them. */
export const captionSchema = z
  .object({
    productId: z.string().min(1).max(64).optional(),
    listingId: z.string().min(1).max(64).optional(),
    imageFileId: fileId.optional(),
    lang: z.enum(['en', 'hinglish', 'tanglish']).nullish(),
  })
  .strict()
  .refine(
    (body) => [body.productId, body.listingId, body.imageFileId].filter(Boolean).length === 1,
    'Give a product, a listing or a photo to draft from.',
  );

/** A song from Instagram's music, and the Reel's length: the post then goes out as a Reel. */
export const reelSchema = z
  .object({
    audioId: z.string().regex(/^\d{1,32}$/, 'Not a song.'),
    seconds: z.union([z.literal(7), z.literal(15), z.literal(30)]),
  })
  .strict();

const musicSchema = z.object({ q: z.string().trim().max(100).default('') });

export const createSchema = z
  .object({
    /** Null or missing: a plain photo post. */
    productId: z.string().min(1).max(64).nullish(),
    /** Real estate: the listing the post shows. */
    listingId: z.string().min(1).max(64).nullish(),
    imageFileId: fileId,
    caption: z.string().max(CAPTION_MAX),
    /** Missing or null: post now. */
    scheduledFor: when.nullish(),
    /** Missing or null: a photo post. */
    reel: reelSchema.nullish(),
  })
  .strict()
  .refine((body) => !(body.productId && body.listingId), 'A post shows a product or a listing.');

/** Exported for tests. */
export const productSchema = z.object({ productId: z.string().min(1).max(64).nullable() });

const updateSchema = z
  .object({
    caption: z.string().max(CAPTION_MAX).optional(),
    scheduledFor: when.optional(),
    reel: reelSchema.optional(),
  })
  .strict()
  .refine(
    (body) => body.caption !== undefined || body.scheduledFor || body.reel,
    'Nothing to change.',
  );

const settingsSchema = z
  .object({
    hashtags: z
      .array(
        z
          .string()
          .trim()
          .regex(/^#?[\p{L}\p{N}_]{1,60}$/u, 'A hashtag is one word: letters, digits or _.'),
      )
      .max(30)
      .transform((tags) => [...new Set(tags.map((tag) => `#${tag.replace(/^#/, '')}`))]),
    alertPhone: z
      .string()
      .trim()
      .transform((value) => value.replace(/[\s+()-]/g, ''))
      .pipe(
        z
          .string()
          .regex(/^\d{10,15}$/, 'Write the number with its country code, e.g. 919876543210.'),
      )
      .nullable(),
    alertTemplate: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{1,512}$/, 'Template names are lower case letters, digits and _.')
      .nullable(),
    alertTemplateLanguage: z
      .string()
      .trim()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'A language code such as en or en_US.')
      .nullable(),
  })
  .strict();

/**
 * The Posts page: photo posts and photo-with-music Reels to the business's
 * Instagram. Owners only. Shops post products; real estate posts listings.
 */
@Controller('api/hotels/:slug/posts')
@HotelScoped()
@ForIndustry('retail', 'realty')
export class InstagramPublishController {
  constructor(
    private readonly publish: InstagramPublishService,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:manage')
  list(
    @CurrentHotel() shop: Hotel,
    @Query(new ZodPipe(listSchema, 'tab')) query: z.infer<typeof listSchema>,
  ) {
    return this.publish.list(shop, query.tab);
  }

  /** The cropped JPEG is the body (see main.ts). `?reel=1` allows shapes up to 9:16. */
  @Post('photo')
  @RequirePermission('product:manage')
  photo(@CurrentHotel() shop: Hotel, @Req() request: Request, @Query('reel') reel?: string) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    return this.publish.uploadPhoto(shop, bytes, request.headers['content-type'], reel === '1');
  }

  /** Instagram's music for apps, for a Reel; trending without `q`. */
  @Get('music')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:manage')
  async music(
    @CurrentHotel() shop: Hotel,
    @Query(new ZodPipe(musicSchema, 'search')) query: z.infer<typeof musicSchema>,
  ) {
    return { tracks: await this.publish.searchMusic(shop, query.q) };
  }

  /** A song's preview, streamed through us (see InstagramPublishService.musicPreview). */
  @Get('music/:audioId/preview')
  @RequirePermission('product:manage')
  async musicPreview(
    @CurrentHotel() shop: Hotel,
    @Param('audioId', new ZodPipe(z.string().regex(/^\d{1,32}$/, 'Not a song.'), 'song'))
    audioId: string,
    @Res() response: Response,
  ) {
    const preview = await this.publish.musicPreview(shop, audioId);
    response.set({
      'Content-Type': preview.contentType,
      'Content-Length': String(preview.bytes.length),
      'Cache-Control': 'private, max-age=3600',
    });
    response.end(preview.bytes);
  }

  @Post('caption')
  @HttpCode(200)
  @RequirePermission('product:manage')
  caption(
    @CurrentHotel() shop: Hotel,
    @Body(new ZodPipe(captionSchema, 'caption')) body: z.infer<typeof captionSchema>,
  ) {
    const source = body.productId
      ? { productId: body.productId }
      : body.listingId
        ? { listingId: body.listingId }
        : { imageFileId: body.imageFileId as string };
    return this.publish.draftCaption(shop, source, body.lang ?? null);
  }

  @Put('settings')
  @RequirePermission('product:manage')
  async settings(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(settingsSchema, 'settings')) body: z.infer<typeof settingsSchema>,
  ) {
    const settings = await this.publish.saveSettings(shop, body);
    await this.record(shop, actor, 'post.settings', shop.id, {
      hashtags: settings.hashtags.length,
      whatsappAlert: Boolean(settings.alertPhone && settings.alertTemplate),
    });
    return settings;
  }

  @Post()
  @RequirePermission('product:manage')
  async create(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(createSchema, 'post')) body: z.infer<typeof createSchema>,
  ) {
    const post = await this.publish.create(shop, actor.userId, {
      productId: body.productId ?? null,
      listingId: body.listingId ?? null,
      imageFileId: body.imageFileId,
      caption: body.caption,
      scheduledFor: body.scheduledFor ?? null,
      reel: body.reel ?? null,
    });
    await this.record(shop, actor, body.reel ? 'post.reel.create' : 'post.create', post.id, {
      productId: body.productId ?? null,
      listingId: body.listingId ?? null,
      ...(body.reel ? { audioId: body.reel.audioId, seconds: body.reel.seconds } : {}),
      scheduledFor: post.scheduledFor,
      now: !body.scheduledFor,
    });
    return post;
  }

  @Patch(':id')
  @RequirePermission('product:manage')
  async update(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(postId, 'post')) id: string,
    @Body(new ZodPipe(updateSchema, 'post')) body: z.infer<typeof updateSchema>,
  ) {
    const post = await this.publish.update(shop, id, body);
    await this.record(shop, actor, 'post.update', id, {
      caption: body.caption !== undefined,
      scheduledFor: body.scheduledFor?.toISOString() ?? null,
      ...(body.reel ? { audioId: body.reel.audioId, seconds: body.reel.seconds } : {}),
    });
    return post;
  }

  /** Sets, changes or clears the product a post shows (published ones are linked at once). */
  @Put(':id/product')
  @ForIndustry('retail')
  @RequirePermission('product:manage')
  async setProduct(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(postId, 'post')) id: string,
    @Body(new ZodPipe(productSchema, 'product')) body: z.infer<typeof productSchema>,
  ) {
    const post = await this.publish.setProduct(shop, id, body.productId);
    await this.record(shop, actor, 'post.product.set', id, { productId: body.productId });
    return post;
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('product:manage')
  async cancel(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(postId, 'post')) id: string,
  ) {
    const result = await this.publish.cancel(shop, id);
    await this.record(shop, actor, 'post.cancel', id, {});
    return result;
  }

  @Post(':id/retry')
  @HttpCode(200)
  @RequirePermission('product:manage')
  async retry(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id', new ZodPipe(postId, 'post')) id: string,
  ) {
    const post = await this.publish.retry(shop, id);
    await this.record(shop, actor, 'post.retry', id, {});
    return post;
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
      targetType: 'instagram_post',
      targetId,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
