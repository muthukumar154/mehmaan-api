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
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { Hotel, Prisma } from '../generated/prisma-mongo';
import { CurrentActor, CurrentHotel } from '../auth/current-user.decorator';
import { ForIndustry, HotelScoped, RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import { ZodPipe } from '../common/zod.pipe';
import { ContentRepository } from '../prisma/mongo/repositories/content.repository';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { ContentService, LIMITS } from './content.service';
import { checkUpload, safeFileName } from './files';
import { FILE_STORAGE, type FileStorage } from './storage/file-storage';

/**
 * The hotel's catalogue, for platform administrators. Every write is
 * audit-logged; item text is mirrored into the knowledge base by the service.
 */

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value ? value : null));

const categoryCreate = z
  .object({
    name: text(LIMITS.categoryName).min(2),
    description: optionalText(LIMITS.categoryDescription),
    enabled: z.boolean().optional(),
  })
  .strict();

const categoryPatch = z
  .object({
    name: text(LIMITS.categoryName).min(2).optional(),
    description: optionalText(LIMITS.categoryDescription).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

const asset = z
  .object({
    fileId: z.string().regex(/^[a-f0-9]{32}$/),
    kind: z.enum(['image', 'pdf']),
    caption: optionalText(120),
  })
  .strict();

const itemCreate = z
  .object({
    title: text(LIMITS.itemTitle).min(2),
    shortDescription: text(LIMITS.shortDescription).min(1),
    details: z.string().trim().max(LIMITS.details).nullish(),
    enabled: z.boolean().optional(),
    assets: z
      .array(asset)
      .max(LIMITS.images + LIMITS.pdfs)
      .optional(),
  })
  .strict();

const itemPatch = itemCreate.partial().strict();

const reorderSchema = z
  .object({
    categoryIds: z.array(z.string().min(1)).max(LIMITS.categories).optional(),
    itemIds: z.array(z.string().min(1)).max(LIMITS.itemsPerCategory).optional(),
  })
  .strict();

const previewSchema = z.object({ message: z.string().trim().min(1).max(300) }).strict();

@Controller('api/admin/hotels/:slug/content')
@RequirePermission('platform:manage')
@HotelScoped()
@ForIndustry('hotel')
export class ContentController {
  constructor(
    private readonly content: ContentService,
    private readonly repo: ContentRepository,
    private readonly audit: AuditLogRepository,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  view(@CurrentHotel() hotel: Hotel) {
    return this.content.view(hotel.id);
  }

  @Post('categories')
  async createCategory(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(categoryCreate, 'category')) body: z.infer<typeof categoryCreate>,
  ) {
    const category = await this.content.createCategory(hotel.id, body);
    await this.record(hotel, actor, 'content.category.create', 'content_category', category.id, {
      name: category.name,
    });
    return category;
  }

  @Patch('categories/:id')
  async updateCategory(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(categoryPatch, 'category')) body: z.infer<typeof categoryPatch>,
  ) {
    const category = await this.content.updateCategory(hotel, id, body);
    await this.record(hotel, actor, 'content.category.update', 'content_category', id, {
      fields: Object.keys(body),
    });
    return category;
  }

  @Delete('categories/:id')
  async deleteCategory(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    const result = await this.content.deleteCategory(hotel, id);
    await this.record(hotel, actor, 'content.category.delete', 'content_category', id, result);
    return { ok: true, ...result };
  }

  @Post('categories/:id/items')
  async createItem(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') categoryId: string,
    @Body(new ZodPipe(itemCreate, 'item')) body: z.infer<typeof itemCreate>,
  ) {
    const item = await this.content.createItem(hotel, categoryId, body);
    await this.record(hotel, actor, 'content.item.create', 'content_item', item.id, {
      title: item.title,
      categoryId,
    });
    return item;
  }

  @Patch('items/:id')
  async updateItem(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodPipe(itemPatch, 'item')) body: z.infer<typeof itemPatch>,
  ) {
    const item = await this.content.updateItem(hotel, id, body);
    await this.record(hotel, actor, 'content.item.update', 'content_item', id, {
      fields: Object.keys(body),
    });
    return item;
  }

  @Delete('items/:id')
  async deleteItem(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ) {
    await this.content.deleteItem(hotel, id);
    await this.record(hotel, actor, 'content.item.delete', 'content_item', id, {});
    return { ok: true };
  }

  @Post('reorder')
  @HttpCode(200)
  async reorder(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(reorderSchema, 'order')) body: z.infer<typeof reorderSchema>,
  ) {
    await this.content.reorder(hotel.id, body);
    await this.record(hotel, actor, 'content.reorder', 'hotel', hotel.id, {
      categories: body.categoryIds?.length ?? 0,
      items: body.itemIds?.length ?? 0,
    });
    return { ok: true };
  }

  /** What a guest message would get, without storing anything. */
  @Post('preview')
  @HttpCode(200)
  preview(
    @CurrentHotel() hotel: Hotel,
    @Body(new ZodPipe(previewSchema, 'preview')) body: z.infer<typeof previewSchema>,
  ) {
    return this.content.preview(hotel, body.message);
  }

  /**
   * Upload: the raw file is the request body (content-type image/jpeg,
   * image/png or application/pdf; name in `x-filename`). The file stays
   * `pending` until an item uses it and is cleaned up otherwise.
   */
  @Post('files')
  async upload(
    @CurrentHotel() hotel: Hotel,
    @CurrentActor() actor: Actor,
    @Req() request: Request,
  ) {
    const bytes = Buffer.isBuffer(request.body) ? request.body : undefined;
    const check = checkUpload(bytes, request.headers['content-type']);
    if (!check.ok) throw new BadRequestException(check.error);

    const name = safeFileName(
      typeof request.headers['x-filename'] === 'string' ? request.headers['x-filename'] : undefined,
      check.file.extension,
    );
    const file = await this.repo.createFile({
      hotelId: hotel.id,
      kind: check.file.kind,
      mimeType: check.file.mimeType,
      size: (bytes as Buffer).length,
      originalName: name,
      storageKey: '',
    });
    const storageKey = `${hotel.id}/${file.id}.${check.file.extension}`;
    try {
      await this.storage.put(storageKey, bytes as Buffer, check.file.mimeType);
      await this.repo.setStorageKey(file.id, storageKey);
    } catch (error) {
      await this.repo.deleteFile(file.id);
      throw error;
    }
    await this.record(hotel, actor, 'content.file.upload', 'stored_file', file.id, {
      kind: file.kind,
      size: file.size,
    });
    return {
      id: file.id,
      kind: file.kind,
      name,
      size: file.size,
      url: this.content.fileUrl(file.id, name),
    };
  }

  private async record(
    hotel: Hotel,
    actor: Actor,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      hotelId: hotel.id,
      actorUserId: actor.userId,
      action,
      targetType,
      targetId,
      metadata: metadata as Prisma.InputJsonValue,
    });
  }
}
