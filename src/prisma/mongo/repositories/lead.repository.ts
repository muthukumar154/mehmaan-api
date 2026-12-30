import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Lead, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type LeadCreateInput = Omit<Prisma.LeadUncheckedCreateInput, 'id'> & { id?: string };

@Injectable()
export class LeadRepository {
  private readonly client = mongoClient;

  findById(id: string): Promise<Lead | null> {
    return this.client.lead.findUnique({ where: { id } });
  }

  findByConversation(conversationId: string): Promise<Lead | null> {
    return this.client.lead.findFirst({ where: { conversationId } });
  }

  findByPhone(hotelId: string, phone: string): Promise<Lead | null> {
    return this.client.lead.findFirst({ where: { hotelId, phone } });
  }

  create(data: LeadCreateInput): Promise<Lead> {
    const { id, ...rest } = data;
    return this.client.lead.create({
      data: { id: id ?? randomUUID().replace(/-/g, ''), ...rest },
    });
  }

  update(id: string, data: Prisma.LeadUpdateInput): Promise<Lead> {
    return this.client.lead.update({ where: { id }, data });
  }

  /** Records activity without a read round trip; safe when many turns land. */
  async touch(id: string, patch: { intent?: string | null } = {}): Promise<void> {
    await this.client.lead.update({
      where: { id },
      data: {
        lastActivityAt: new Date(),
        ...(patch.intent === undefined ? {} : { intent: patch.intent }),
      },
    });
  }

  listForHotel(
    hotelId: string,
    params: {
      status?: string;
      take?: number;
      q?: string;
      /** A user id, or null for leads nobody has yet. */
      assignedTo?: string | null;
    } = {},
  ): Promise<Lead[]> {
    // Prisma's `contains` is a plain substring match, so no escaping is needed.
    const term = params.q?.trim();
    return this.client.lead.findMany({
      where: {
        hotelId,
        ...(params.status ? { status: params.status } : {}),
        ...(params.assignedTo === undefined
          ? {}
          : params.assignedTo === null
            ? { AND: [{ OR: [{ assignedTo: null }, { assignedTo: { isSet: false } }] }] }
            : { assignedTo: params.assignedTo }),
        ...(term
          ? {
              OR: [
                { name: { contains: term, mode: 'insensitive' } },
                { phone: { contains: term } },
                { username: { contains: term.replace(/^@/, ''), mode: 'insensitive' } },
                { email: { contains: term, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { lastActivityAt: 'desc' },
      take: params.take ?? 50,
    });
  }

  async countByStatus(hotelId: string): Promise<Record<string, number>> {
    const groups = await this.client.lead.groupBy({
      by: ['status'],
      where: { hotelId },
      _count: true,
    });
    return Object.fromEntries(groups.map((group) => [group.status, group._count]));
  }
}
