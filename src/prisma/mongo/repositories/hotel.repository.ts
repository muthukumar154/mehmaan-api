import { Injectable } from '@nestjs/common';
import type { Hotel, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

@Injectable()
export class HotelRepository {
  private readonly client = mongoClient;

  findBySlug(slug: string): Promise<Hotel | null> {
    return this.client.hotel.findUnique({ where: { slug } });
  }

  findById(id: string): Promise<Hotel | null> {
    return this.client.hotel.findUnique({ where: { id } });
  }

  findByIds(ids: string[]): Promise<Hotel[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.client.hotel.findMany({ where: { id: { in: ids } }, orderBy: { name: 'asc' } });
  }

  async list(params: { skip?: number; take?: number; status?: string } = {}): Promise<Hotel[]> {
    return this.client.hotel.findMany({
      where: params.status ? { status: params.status } : undefined,
      orderBy: { createdAt: 'desc' },
      skip: params.skip ?? 0,
      take: params.take ?? 50,
    });
  }

  create(data: Prisma.HotelCreateInput): Promise<Hotel> {
    return this.client.hotel.create({ data });
  }

  findByOrganizationIds(organizationIds: string[]): Promise<Hotel[]> {
    if (!organizationIds.length) return Promise.resolve([]);
    return this.client.hotel.findMany({
      where: { organizationId: { in: organizationIds } },
      orderBy: { name: 'asc' },
    });
  }

  findByOrganizationId(organizationId: string): Promise<Hotel | null> {
    return this.client.hotel.findUnique({ where: { organizationId } });
  }

  update(id: string, data: Prisma.HotelUpdateInput): Promise<Hotel> {
    return this.client.hotel.update({ where: { id }, data });
  }

  /** Bumps the knowledge-base version so cached answers key on the new content. */
  async bumpKbVersion(id: string): Promise<Hotel | null> {
    const hotel = await this.findById(id);
    if (!hotel) return null;
    return this.client.hotel.update({
      where: { id },
      data: { kbVersion: hotel.kbVersion + 1, lastIngestedAt: new Date() },
    });
  }
}
