import { Injectable } from '@nestjs/common';
import type { Hotel, Prisma } from '../../../generated/prisma-mongo';
import { previousSlugsAfter } from '../../../hotels/slug';
import { mongoClient } from '../../mongo.client';

@Injectable()
export class HotelRepository {
  private readonly client = mongoClient;

  /** The business at this address, or the one that had it before it was changed. */
  async findBySlug(slug: string): Promise<Hotel | null> {
    return (
      (await this.client.hotel.findUnique({ where: { slug } })) ??
      this.client.hotel.findFirst({ where: { previousSlugs: { has: slug } } })
    );
  }

  /** Moves a business (and its auth organization) to a new address, keeping the old one. */
  async changeSlug(hotel: Hotel, slug: string): Promise<Hotel> {
    const [updated] = await this.client.$transaction([
      this.client.hotel.update({
        where: { id: hotel.id },
        data: {
          slug,
          previousSlugs: previousSlugsAfter(hotel.previousSlugs ?? [], hotel.slug, slug),
        },
      }),
      this.client.organization.update({ where: { id: hotel.organizationId }, data: { slug } }),
    ]);
    return updated;
  }

  /**
   * Inbound WhatsApp routing: Meta sends the receiving number's id, not ours.
   *
   * Prisma's nested composite filter (`channel: { is: ... }`) compiles to an
   * `$expr` that does not match on Atlas, so this uses a raw dot-path filter and
   * then re-reads the document through the typed client. The index on
   * `channel.whatsappPhoneNumberId` is created by `scripts/db/mongo-indexes.ts`.
   */
  findByWhatsappPhoneNumberId(phoneNumberId: string): Promise<Hotel | null> {
    return this.findActiveByChannelField('channel.whatsappPhoneNumberId', phoneNumberId);
  }

  /** Inbound Instagram routing: Meta sends the receiving account id (entry.id). */
  findByInstagramAccountId(accountId: string): Promise<Hotel | null> {
    return this.findActiveByChannelField('channel.instagramAccountId', accountId);
  }

  /**
   * The id of any hotel (active or not) holding this channel id, so two hotels
   * can never claim the same WhatsApp number or Instagram account.
   */
  async findIdByChannelField(
    path: 'channel.whatsappPhoneNumberId' | 'channel.instagramAccountId',
    value: string,
  ): Promise<string | null> {
    const result = (await this.client.$runCommandRaw({
      find: 'hotels',
      filter: { [path]: value },
      projection: { _id: 1 },
      limit: 1,
    })) as { cursor?: { firstBatch?: Array<{ _id?: unknown }> } };
    const id = result.cursor?.firstBatch?.[0]?._id;
    return typeof id === 'string' ? id : null;
  }

  private async findActiveByChannelField(path: string, value: string): Promise<Hotel | null> {
    const result = (await this.client.$runCommandRaw({
      find: 'hotels',
      filter: { [path]: value },
      projection: { _id: 1 },
      limit: 1,
    })) as { cursor?: { firstBatch?: Array<{ _id?: unknown }> } };

    const id = result.cursor?.firstBatch?.[0]?._id;
    if (typeof id !== 'string') return null;

    // Status is checked after the typed read: Mongo documents written before a
    // default existed have no `status` field, so a raw filter would miss them.
    const hotel = await this.findById(id);
    return hotel && hotel.status === 'active' ? hotel : null;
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
