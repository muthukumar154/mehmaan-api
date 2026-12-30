import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
  ContentAsset,
  ContentCategory,
  ContentItem,
  StoredFile,
} from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const newId = () => randomUUID().replace(/-/g, '');

/**
 * Structured content: categories, items and the uploaded files they use.
 * Everything is scoped by hotelId; callers never look anything up by id alone.
 */
@Injectable()
export class ContentRepository {
  private readonly client = mongoClient;

  // ── Categories ──────────────────────────────────────────────────────

  listCategories(hotelId: string): Promise<ContentCategory[]> {
    return this.client.contentCategory.findMany({
      where: { hotelId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  findCategory(hotelId: string, id: string): Promise<ContentCategory | null> {
    return this.client.contentCategory.findFirst({ where: { hotelId, id } });
  }

  findCategoryBySlug(hotelId: string, slug: string): Promise<ContentCategory | null> {
    return this.client.contentCategory.findFirst({ where: { hotelId, slug } });
  }

  createCategory(input: {
    hotelId: string;
    slug: string;
    name: string;
    description: string | null;
    enabled: boolean;
    sortOrder: number;
  }): Promise<ContentCategory> {
    return this.client.contentCategory.create({ data: { id: newId(), ...input } });
  }

  updateCategory(
    id: string,
    data: Partial<Pick<ContentCategory, 'name' | 'description' | 'enabled' | 'sortOrder'>>,
  ): Promise<ContentCategory> {
    return this.client.contentCategory.update({ where: { id }, data });
  }

  async deleteCategory(hotelId: string, id: string): Promise<void> {
    await this.client.contentItem.deleteMany({ where: { hotelId, categoryId: id } });
    await this.client.contentCategory.deleteMany({ where: { hotelId, id } });
  }

  // ── Items ───────────────────────────────────────────────────────────

  listItems(hotelId: string, categoryId?: string): Promise<ContentItem[]> {
    return this.client.contentItem.findMany({
      where: { hotelId, ...(categoryId ? { categoryId } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  findItem(hotelId: string, id: string): Promise<ContentItem | null> {
    return this.client.contentItem.findFirst({ where: { hotelId, id } });
  }

  createItem(input: {
    hotelId: string;
    categoryId: string;
    title: string;
    shortDescription: string;
    details: string;
    enabled: boolean;
    sortOrder: number;
    assets: ContentAsset[];
  }): Promise<ContentItem> {
    return this.client.contentItem.create({ data: { id: newId(), ...input } });
  }

  updateItem(
    id: string,
    data: Partial<
      Pick<
        ContentItem,
        'title' | 'shortDescription' | 'details' | 'enabled' | 'sortOrder' | 'assets'
      >
    >,
  ): Promise<ContentItem> {
    return this.client.contentItem.update({ where: { id }, data });
  }

  async deleteItem(hotelId: string, id: string): Promise<void> {
    await this.client.contentItem.deleteMany({ where: { hotelId, id } });
  }

  /** True when the hotel has at least one enabled category with an enabled item. */
  async hasEnabledContent(hotelId: string): Promise<boolean> {
    const item = await this.client.contentItem.findFirst({
      where: { hotelId, enabled: true },
      select: { id: true },
    });
    return Boolean(item);
  }

  // ── Files ───────────────────────────────────────────────────────────

  /** File ids double as public URL segments, so they are long and random. */
  createFile(input: Omit<StoredFile, 'id' | 'createdAt' | 'status'>): Promise<StoredFile> {
    return this.client.storedFile.create({
      data: { id: randomBytes(16).toString('hex'), status: 'pending', ...input },
    });
  }

  findFile(id: string): Promise<StoredFile | null> {
    return this.client.storedFile.findUnique({ where: { id } });
  }

  listFiles(hotelId: string, ids: string[]): Promise<StoredFile[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.client.storedFile.findMany({ where: { hotelId, id: { in: ids } } });
  }

  async setStorageKey(id: string, storageKey: string): Promise<void> {
    await this.client.storedFile.update({ where: { id }, data: { storageKey } });
  }

  async markLinked(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.client.storedFile.updateMany({
      where: { id: { in: ids } },
      data: { status: 'linked' },
    });
  }

  /** Pending uploads older than `before`, or linked files nothing uses any more. */
  async listUnusedFiles(before: Date, take = 200): Promise<StoredFile[]> {
    const pending = await this.client.storedFile.findMany({
      where: { status: 'pending', createdAt: { lt: before } },
      take,
    });
    const linked = await this.client.storedFile.findMany({
      where: { status: 'linked', createdAt: { lt: before } },
      take: 1_000,
    });
    if (!linked.length) return pending;
    const items = await this.client.contentItem.findMany({
      where: { hotelId: { in: [...new Set(linked.map((file) => file.hotelId))] } },
      select: { assets: true },
    });
    const used = new Set(items.flatMap((item) => item.assets.map((asset) => asset.fileId)));
    // The welcome message's media is in use too.
    const hotels = await this.client.hotel.findMany({
      where: { id: { in: [...new Set(linked.map((file) => file.hotelId))] } },
      select: { persona: true },
    });
    for (const hotel of hotels) {
      if (hotel.persona.welcomeMedia?.fileId) used.add(hotel.persona.welcomeMedia.fileId);
    }
    // So are the direct booking engine's room-type photos.
    const roomTypes = await this.client.roomType.findMany({
      where: { hotelId: { in: [...new Set(linked.map((file) => file.hotelId))] } },
      select: { photoFileIds: true },
    });
    for (const roomType of roomTypes) for (const id of roomType.photoFileIds) used.add(id);
    // And the photos of a shop's products.
    const products = await this.client.product.findMany({
      where: { hotelId: { in: [...new Set(linked.map((file) => file.hotelId))] } },
      select: { photoFileIds: true },
    });
    for (const product of products) for (const id of product.photoFileIds) used.add(id);
    // And a real-estate business's listing photos.
    const listings = await this.client.listing.findMany({
      where: { hotelId: { in: [...new Set(linked.map((file) => file.hotelId))] } },
      select: { photoFileIds: true },
    });
    for (const listing of listings) for (const id of listing.photoFileIds) used.add(id);
    // And photos (and Reel videos) of Instagram posts made from the dashboard, scheduled or done.
    const posts = await this.client.instagramPublish.findMany({
      where: {
        hotelId: { in: [...new Set(linked.map((file) => file.hotelId))] },
        status: { not: 'cancelled' },
      },
      select: { imageFileId: true, videoFileId: true },
    });
    for (const post of posts) {
      used.add(post.imageFileId);
      if (post.videoFileId) used.add(post.videoFileId);
    }
    return [...pending, ...linked.filter((file) => !used.has(file.id))].slice(0, take);
  }

  async deleteFile(id: string): Promise<void> {
    await this.client.storedFile.deleteMany({ where: { id } });
  }
}
