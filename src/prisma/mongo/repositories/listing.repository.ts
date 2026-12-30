import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Listing, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type ListingData = Omit<
  Prisma.ListingCreateInput,
  'id' | 'hotelId' | 'createdAt' | 'updatedAt'
>;

/** A real-estate business's property listings. */
@Injectable()
export class ListingRepository {
  private readonly client = mongoClient;

  list(hotelId: string): Promise<Listing[]> {
    return this.client.listing.findMany({ where: { hotelId }, orderBy: { createdAt: 'desc' } });
  }

  find(hotelId: string, id: string): Promise<Listing | null> {
    return this.client.listing.findFirst({ where: { id, hotelId } });
  }

  byCode(hotelId: string, codeKey: string): Promise<Listing | null> {
    return this.client.listing.findFirst({ where: { hotelId, codeKey } });
  }

  byInstagramMedia(hotelId: string, mediaId: string): Promise<Listing | null> {
    return this.client.listing.findFirst({ where: { hotelId, instagramMediaId: mediaId } });
  }

  /** Which of these Instagram posts are listings already. */
  async withInstagramMedia(hotelId: string, mediaIds: string[]) {
    if (!mediaIds.length) return [];
    return this.client.listing.findMany({
      where: { hotelId, instagramMediaId: { in: mediaIds } },
      select: { id: true, code: true, title: true, status: true, instagramMediaId: true },
    });
  }

  byExternalId(hotelId: string, externalId: string): Promise<Listing | null> {
    return this.client.listing.findFirst({ where: { hotelId, externalId } });
  }

  /** Listings synced from the client's Supabase. */
  synced(hotelId: string): Promise<Listing[]> {
    return this.client.listing.findMany({ where: { hotelId, externalId: { not: null } } });
  }

  async codeKeys(hotelId: string, prefix: string): Promise<string[]> {
    const rows = await this.client.listing.findMany({
      where: { hotelId, codeKey: { startsWith: prefix } },
      select: { codeKey: true },
    });
    return rows.map((row) => row.codeKey);
  }

  create(hotelId: string, data: ListingData): Promise<Listing> {
    return this.client.listing.create({
      data: { id: randomUUID().replace(/-/g, ''), hotelId, ...data },
    });
  }

  /** Null when the listing is not this business's. */
  async update(
    hotelId: string,
    id: string,
    data: Prisma.ListingUpdateInput,
  ): Promise<Listing | null> {
    if (!(await this.find(hotelId, id))) return null;
    return this.client.listing.update({ where: { id }, data });
  }

  async remove(hotelId: string, id: string): Promise<boolean> {
    const { count } = await this.client.listing.deleteMany({ where: { id, hotelId } });
    return count > 0;
  }
}
