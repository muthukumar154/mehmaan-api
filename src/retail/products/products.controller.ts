import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ImageSearchService, PHOTO_SEARCHES_PER_DAY, PHOTO_THRESHOLDS } from '../image-search';
import type { Request } from 'express';
import { z } from 'zod';
import type { Hotel, Prisma } from '../../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../../auth/decorators';
import type { Actor } from '../../auth/policy';
import { ZodPipe } from '../../common/zod.pipe';
import { ConfigService } from '../../config/config.service';
import { checkUpload, safeFileName } from '../../content/files';
import { FILE_STORAGE, type FileStorage } from '../../content/storage/file-storage';
import { ContentRepository } from '../../prisma/mongo/repositories/content.repository';
import { AuditLogRepository } from '../../prisma/mongo/repositories/ops.repository';
import { IMPORT_COLUMNS, IMPORT_LIMITS } from './import';
import { ProductSearchService } from '../product-search';
import { ProductImportService } from './import.service';
import { MAX_PHOTOS } from './photo-details';
import { PhotoDetailsService } from './photo-details.service';
import { cleanChart, PRODUCT_LIMITS, ProductsService } from './products.service';

// Money is integer paise. ₹10,00,000 is the ceiling.
const paise = z.number().int().min(100).max(100_000_000);
const inches = z
  .number()
  .min(10)
  .max(100)
  .nullish()
  .transform((value) => value ?? null);

const sizeChart = z
  .array(
    z
      .object({
        size: z.string().trim().min(1).max(20),
        bustMin: inches,
        bustMax: inches,
        waistMin: inches,
        waistMax: inches,
        hipMin: inches,
        hipMax: inches,
      })
      .strict(),
  )
  .max(PRODUCT_LIMITS.sizeRows)
  .transform(cleanChart);

const stock = {
  inStock: z.boolean().optional(),
  count: z.number().int().min(0).max(9_999).nullable().optional(),
};

/** Checked against the shop's own list in the service. */
const typeId = z.string().regex(/^[a-z0-9_]{2,40}$/);

const fileId = z.string().regex(/^[a-f0-9]{32}$/);

const variantList = z
  .array(
    z
      .object({ colour: z.string().max(40), size: z.string().trim().min(1).max(20), ...stock })
      .strict(),
  )
  .max(PRODUCT_LIMITS.variants);

const fields = {
  code: z.string().trim().max(24).nullish(),
  type: typeId,
  name: z.string().trim().min(2).max(80),
  description: z
    .string()
    .trim()
    .max(1_000)
    .nullish()
    .transform((value) => value || null),
  price: paise,
  offerPrice: paise.nullish().transform((value) => value ?? null),
  photoFileIds: z.array(fileId).max(PRODUCT_LIMITS.photos),
  photoColours: z
    .array(z.object({ fileId, colour: z.string().trim().min(1).max(40) }).strict())
    .max(PRODUCT_LIMITS.photos),
  attributes: z.record(z.string().max(40), z.string().max(80)),
  sizeChart,
  active: z.boolean(),
  variants: variantList.min(1, 'Add at least one size.'),
};
const createSchema = z
  .object({
    ...fields,
    photoFileIds: fields.photoFileIds.default([]),
    photoColours: fields.photoColours.default([]),
    attributes: fields.attributes.default({}),
    sizeChart: sizeChart.default([]),
    active: fields.active.default(true),
  })
  .strict();

/**
 * `.partial()` alone is not enough: a field that turns "missing" into null
 * would clear what the request never mentioned.
 */
const patchSchema = z
  .object({
    ...fields,
    description: z.string().trim().max(1_000).nullable(),
    offerPrice: paise.nullable(),
  })
  .partial()
  .strict();

const photoDetailsSchema = z
  .object({
    photoFileIds: z.array(fileId).min(1).max(MAX_PHOTOS),
    type: typeId.nullish().transform((value) => value ?? null),
  })
  .strict();

const importCheckSchema = z
  .object({
    rows: z
      .array(
        z
          .object({
            row: z.number().int().min(1).max(1_048_576),
            cells: z.partialRecord(z.enum(IMPORT_COLUMNS), z.string().max(2_000)),
            details: z.record(z.string().max(40), z.string().max(2_000)).default({}),
          })
          .strict(),
      )
      .min(1, 'The file has no rows.')
      .max(IMPORT_LIMITS.rows),
    defaultType: typeId.nullable(),
    typeNames: z.record(z.string().max(2_000), typeId).default({}),
  })
  .strict();

const importSchema = z
  .object({
    existing: z.enum(['skip', 'update']),
    active: z.boolean(),
    items: z
      .array(
        z
          .object({
            isNew: z.boolean(),
            code: z.string().trim().min(1).max(24),
            type: typeId,
            name: fields.name.nullable(),
            description: z.string().trim().max(1_000).nullable(),
            price: paise.nullable(),
            offerPrice: paise.nullable(),
            attributes: fields.attributes,
            variants: variantList,
          })
          .strict(),
      )
      .min(1)
      .max(IMPORT_LIMITS.batch),
  })
  .strict();

const addPhotosSchema = z
  .object({
    photoFileIds: z.array(fileId).min(1).max(PRODUCT_LIMITS.photos),
    photoColours: fields.photoColours.default([]),
  })
  .strict();

const stockSchema = z
  .object({
    changes: z
      .array(z.object({ variantId: z.string().min(1).max(64), ...stock }).strict())
      .min(1)
      .max(PRODUCT_LIMITS.variants),
  })
  .strict();

const listSchema = z.object({
  q: z.string().trim().max(80).optional(),
  type: typeId.optional(),
  stock: z.enum(['in', 'out']).optional(),
  page: z.coerce.number().int().min(1).max(1_000).default(1),
});
const chartSchema = z.object({ rows: sizeChart }).strict();
const typeSwitchSchema = z.object({ enabled: z.boolean() }).strict();
const ownTypeSchema = z
  .object({
    name: z.string().trim().min(2).max(40),
    prefix: z.string().trim().max(5),
    sizes: z
      .array(z.string().trim().min(1).max(20))
      .min(1, 'Add at least one size.')
      .max(PRODUCT_LIMITS.typeSizes),
    chart: z.boolean(),
  })
  .strict();

/**
 * A shop's products. Owners change everything; staff may only change stock,
 * which has its own route and permission.
 */
@Controller('api/hotels/:slug/products')
@HotelScoped()
@ForIndustry('retail')
export class ProductsController {
  constructor(
    private readonly products: ProductsService,
    private readonly photoDetails: PhotoDetailsService,
    private readonly imports: ProductImportService,
    private readonly search: ProductSearchService,
    private readonly images: ImageSearchService,
    private readonly files: ContentRepository,
    private readonly audit: AuditLogRepository,
    private readonly config: ConfigService,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:read')
  list(
    @CurrentHotel() shop: Hotel,
    @Query(new ZodPipe(listSchema, 'search')) query: z.infer<typeof listSchema>,
  ) {
    return this.products.list(shop, query);
  }

  @Get('setup')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:read')
  setup(@CurrentHotel() shop: Hotel) {
    return this.products.setup(shop);
  }

  /** Offer this type for new products, or stop offering it. */
  @Put('types/:type/enabled')
  @RequirePermission('product:manage')
  async switchType(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('type', new ZodPipe(typeId, 'product type')) type: string,
    @Body(new ZodPipe(typeSwitchSchema, 'switch')) body: z.infer<typeof typeSwitchSchema>,
  ) {
    const setup = await this.products.switchType(shop, type, body.enabled);
    await this.record(shop, actor, 'product.types', type, body);
    return setup;
  }

  @Post('types')
  @RequirePermission('product:manage')
  async createType(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(ownTypeSchema, 'product type')) body: z.infer<typeof ownTypeSchema>,
  ) {
    const { id, setup } = await this.products.createType(shop, body);
    await this.record(shop, actor, 'product.types', id, { created: body.name });
    return setup;
  }

  @Patch('types/:type')
  @RequirePermission('product:manage')
  async updateType(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('type', new ZodPipe(typeId, 'product type')) type: string,
    @Body(new ZodPipe(ownTypeSchema, 'product type')) body: z.infer<typeof ownTypeSchema>,
  ) {
    const setup = await this.products.updateType(shop, type, body);
    await this.record(shop, actor, 'product.types', type, { changed: body.name });
    return setup;
  }

  @Delete('types/:type')
  @RequirePermission('product:manage')
  async deleteType(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('type', new ZodPipe(typeId, 'product type')) type: string,
  ) {
    const { name, setup } = await this.products.deleteType(shop, type);
    await this.record(shop, actor, 'product.types', type, { deleted: name });
    return setup;
  }

  @Put('size-charts/:type')
  @RequirePermission('product:manage')
  async setSizeChart(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('type', new ZodPipe(typeId, 'product type')) type: string,
    @Body(new ZodPipe(chartSchema, 'size chart')) body: z.infer<typeof chartSchema>,
  ) {
    const setup = await this.products.setSizeChart(shop, type, body.rows);
    await this.record(shop, actor, 'product.size_chart', type, { sizes: body.rows.length });
    return setup;
  }

  /**
   * The raw JPEG or PNG is the body, its name in `x-filename`. The file is
   * removed after a day unless a product lists it.
   */
  @Post('photos')
  @RequirePermission('product:manage')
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

  /** Suggestions for the form, read from photos by AI. Saves nothing. */
  @Post('photo-details')
  @HttpCode(200)
  @RequirePermission('product:manage')
  readPhotos(
    @CurrentHotel() shop: Hotel,
    @Body(new ZodPipe(photoDetailsSchema, 'photos')) body: z.infer<typeof photoDetailsSchema>,
  ) {
    return this.photoDetails.read(shop, body.photoFileIds, body.type);
  }

  @Get('codes')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:manage')
  codes(@CurrentHotel() shop: Hotel) {
    return this.products.codes(shop);
  }

  /** How many products customers can find by meaning; the rest are being updated. */
  @Get('search-status')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:read')
  async searchStatus(@CurrentHotel() shop: Hotel) {
    const [words, photos] = await Promise.all([
      this.search.status(shop.id),
      this.images.status(shop.id),
    ]);
    return { ...words, photos };
  }

  /**
   * The shop's products most like a photo (the raw JPEG or PNG is the body),
   * as a customer's photo would be matched. The photo is not kept.
   */
  @Post('search-by-photo')
  @HttpCode(200)
  @RequirePermission('product:read')
  async searchByPhoto(@CurrentHotel() shop: Hotel, @Req() request: Request) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkUpload(bytes, request.headers['content-type'], ['image']);
    if (!check.ok) throw new BadRequestException(check.error);
    const found = await this.images.find(shop.id, {
      bytes: bytes as Buffer,
      mimeType: check.file.mimeType,
    });
    if (!found.ok) {
      if (found.reason === 'off') {
        throw new ServiceUnavailableException('Search by photo is not set up on this server.');
      }
      if (found.reason === 'limit') {
        throw new HttpException(
          `Photo searches are used up for today (${PHOTO_SEARCHES_PER_DAY}). Try again tomorrow.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new ServiceUnavailableException('The photo reader did not answer. Try again.');
    }
    const top = found.ranked.slice(0, 6);
    const photos = await this.products.photoUrls(
      shop.id,
      top.map((item) => item.product),
    );
    const sure = found.match.kind === 'sure' ? found.match.product.id : null;
    return {
      match: found.match.kind,
      items: top.map(({ product, score }) => ({
        id: product.id,
        code: product.code,
        name: product.name,
        photoUrl: photos.get(product.id)?.url ?? null,
        score: Math.round(score * 1000) / 1000,
        closeness:
          product.id === sure ? 'same' : score >= PHOTO_THRESHOLDS.similar ? 'similar' : 'far',
      })),
    };
  }

  /** What importing these rows would do. Saves nothing. */
  @Post('import/check')
  @HttpCode(200)
  @RequirePermission('product:manage')
  checkImport(
    @CurrentHotel() shop: Hotel,
    @Body(new ZodPipe(importCheckSchema, 'file')) body: z.infer<typeof importCheckSchema>,
  ) {
    return this.imports.check(shop, body);
  }

  /** Saves one batch of checked products. Safe to send again. */
  @Post('import')
  @HttpCode(200)
  @RequirePermission('product:manage')
  async importProducts(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(importSchema, 'products')) body: z.infer<typeof importSchema>,
  ) {
    const results = await this.imports.save(shop, body);
    const count = (status: string) => results.filter((result) => result.status === status).length;
    await this.record(shop, actor, 'product.import', shop.id, {
      created: count('created'),
      updated: count('updated'),
      skipped: count('skipped'),
      failed: count('failed'),
      firstCode: results[0].code,
    });
    return { results };
  }

  @Post(':id/photos')
  @HttpCode(200)
  @RequirePermission('product:manage')
  async addPhotos(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(addPhotosSchema, 'photos')) body: z.infer<typeof addPhotosSchema>,
  ) {
    const result = await this.products.addPhotos(shop, id, body.photoFileIds, body.photoColours);
    await this.record(shop, actor, 'product.update', id, {
      code: result.code,
      photosAdded: result.added,
    });
    return result;
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('product:read')
  get(@CurrentHotel() shop: Hotel, @Param('id') id: string) {
    return this.products.get(shop, id);
  }

  @Post()
  @RequirePermission('product:manage')
  async create(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(createSchema, 'product')) body: z.infer<typeof createSchema>,
  ) {
    const product = await this.products.create(shop, body);
    await this.record(shop, actor, 'product.create', product.id, {
      code: product.code,
      price: product.price,
      offerPrice: product.offerPrice,
    });
    return product;
  }

  @Patch(':id')
  @RequirePermission('product:manage')
  async update(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(patchSchema, 'product')) body: z.infer<typeof patchSchema>,
  ) {
    const product = await this.products.update(shop, id, body);
    await this.record(shop, actor, 'product.update', id, {
      code: product.code,
      fields: Object.keys(body),
      ...(body.price !== undefined ? { price: body.price } : {}),
      ...(body.offerPrice !== undefined ? { offerPrice: body.offerPrice } : {}),
    });
    return product;
  }

  @Patch(':id/stock')
  @RequirePermission('product:stock')
  async setStock(
    @CurrentHotel() shop: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(stockSchema, 'stock change')) body: z.infer<typeof stockSchema>,
  ) {
    const { code, product } = await this.products.setStock(shop, id, body.changes);
    await this.record(shop, actor, 'product.stock', id, { code, changes: body.changes });
    return product;
  }

  @Delete(':id')
  @RequirePermission('product:manage')
  async delete(@CurrentHotel() shop: Hotel, @CurrentActor() actor: Actor, @Param('id') id: string) {
    const removed = await this.products.delete(shop, id);
    await this.record(shop, actor, 'product.delete', id, removed);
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
