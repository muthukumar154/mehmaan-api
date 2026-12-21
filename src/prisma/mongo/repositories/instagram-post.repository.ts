import { Injectable } from '@nestjs/common';
import type { InstagramPost } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

const idOf = (hotelId: string, mediaId: string) => `${hotelId}:${mediaId}`;

type PostToLink = Pick<InstagramPost, 'mediaId' | 'productId' | 'permalink' | 'mediaType'>;

/** Only the stored fields: callers pass posts with photos, which Prisma refuses. */
export function postRow(hotelId: string, post: PostToLink) {
  const { mediaId, productId, permalink, mediaType } = post;
  return { id: idOf(hotelId, mediaId), hotelId, mediaId, productId, permalink, mediaType };
}

/** Which product each of a shop's Instagram posts shows. */
@Injectable()
export class InstagramPostRepository {
  private readonly client = mongoClient;

  find(hotelId: string, mediaId: string): Promise<InstagramPost | null> {
    return this.client.instagramPost.findUnique({ where: { id: idOf(hotelId, mediaId) } });
  }

  list(hotelId: string, mediaIds: string[]): Promise<InstagramPost[]> {
    if (!mediaIds.length) return Promise.resolve([]);
    return this.client.instagramPost.findMany({
      where: { id: { in: mediaIds.map((mediaId) => idOf(hotelId, mediaId)) } },
    });
  }

  forProduct(hotelId: string, productId: string): Promise<InstagramPost[]> {
    return this.client.instagramPost.findMany({
      where: { hotelId, productId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Links the post, or moves it to another product. */
  async link(hotelId: string, post: PostToLink): Promise<void> {
    const row = postRow(hotelId, post);
    await this.client.instagramPost.upsert({
      where: { id: row.id },
      create: row,
      update: { productId: row.productId, permalink: row.permalink },
    });
  }

  async unlink(hotelId: string, mediaId: string): Promise<void> {
    await this.client.instagramPost.deleteMany({ where: { id: idOf(hotelId, mediaId) } });
  }

  async forgetProduct(hotelId: string, productId: string): Promise<void> {
    await this.client.instagramPost.deleteMany({ where: { hotelId, productId } });
  }
}
