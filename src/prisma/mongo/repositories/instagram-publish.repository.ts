import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { InstagramPublish, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type PublishStatus = 'scheduled' | 'publishing' | 'published' | 'failed' | 'cancelled';

export type NewPublish = Pick<
  InstagramPublish,
  'hotelId' | 'productId' | 'imageFileId' | 'caption' | 'scheduledFor' | 'createdBy'
> &
  Partial<Pick<InstagramPublish, 'kind' | 'music' | 'reelSeconds'>>;

/** Photo posts and photo-with-music Reels a shop makes on Instagram from the dashboard. */
@Injectable()
export class InstagramPublishRepository {
  private readonly client = mongoClient;

  create(input: NewPublish): Promise<InstagramPublish> {
    return this.client.instagramPublish.create({
      data: { id: randomUUID().replace(/-/g, ''), status: 'scheduled', ...input },
    });
  }

  find(hotelId: string, id: string): Promise<InstagramPublish | null> {
    return this.client.instagramPublish.findFirst({ where: { id, hotelId } });
  }

  findById(id: string): Promise<InstagramPublish | null> {
    return this.client.instagramPublish.findUnique({ where: { id } });
  }

  /** Scheduled soonest first; the rest newest first. */
  list(hotelId: string, statuses: PublishStatus[], take = 100): Promise<InstagramPublish[]> {
    const upcoming = statuses.every((status) => status === 'scheduled' || status === 'publishing');
    return this.client.instagramPublish.findMany({
      where: { hotelId, status: { in: statuses } },
      orderBy: upcoming ? { scheduledFor: 'asc' } : { updatedAt: 'desc' },
      take,
    });
  }

  async counts(hotelId: string): Promise<Record<PublishStatus | 'failedUnseen', number>> {
    const rows = await this.client.instagramPublish.groupBy({
      by: ['status'],
      where: { hotelId },
      _count: { _all: true },
    });
    const count = (status: PublishStatus) =>
      rows.find((row) => row.status === status)?._count._all ?? 0;
    const failedUnseen = await this.client.instagramPublish.count({
      where: { hotelId, status: 'failed', failureSeenAt: null },
    });
    return {
      scheduled: count('scheduled'),
      publishing: count('publishing'),
      published: count('published'),
      failed: count('failed'),
      cancelled: count('cancelled'),
      failedUnseen,
    };
  }

  /**
   * Changes the row only while it is in one of `from`. False when someone else
   * changed it first (cancelled, or another run is publishing it).
   */
  async move(
    id: string,
    from: PublishStatus[],
    data: Prisma.InstagramPublishUpdateManyMutationInput,
  ): Promise<boolean> {
    const result = await this.client.instagramPublish.updateMany({
      where: { id, status: { in: from } },
      data,
    });
    return result.count === 1;
  }

  async update(id: string, data: Prisma.InstagramPublishUpdateInput): Promise<InstagramPublish> {
    return this.client.instagramPublish.update({ where: { id }, data });
  }

  async markFailuresSeen(hotelId: string, at = new Date()): Promise<void> {
    await this.client.instagramPublish.updateMany({
      where: { hotelId, status: 'failed', failureSeenAt: null },
      data: { failureSeenAt: at },
    });
  }
}
