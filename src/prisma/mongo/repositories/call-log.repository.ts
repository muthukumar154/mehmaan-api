import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { CallLog, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

export type NewCallLog = Omit<Prisma.CallLogCreateInput, 'id' | 'createdAt'>;

/** WhatsApp calls and what the voice agent did on them. */
@Injectable()
export class CallLogRepository {
  private readonly client = mongoClient;

  /** One row per call: a repeated save of the same call updates it. */
  save(input: NewCallLog): Promise<CallLog> {
    const { hotelId, callId, ...rest } = input;
    return this.client.callLog.upsert({
      where: { hotelId_callId: { hotelId, callId } },
      create: { id: randomUUID().replace(/-/g, ''), hotelId, callId, ...rest },
      update: rest,
    });
  }

  find(hotelId: string, id: string): Promise<CallLog | null> {
    return this.client.callLog.findFirst({ where: { id, hotelId } });
  }

  recent(hotelId: string, take = 50): Promise<CallLog[]> {
    return this.client.callLog.findMany({
      where: { hotelId },
      orderBy: { startedAt: 'desc' },
      take,
    });
  }

  /** Calls the agent answered since `since`, for every shop: the free tier is shared. */
  answeredSince(since: Date): Promise<number> {
    return this.client.callLog.count({ where: { outcome: 'answered', startedAt: { gte: since } } });
  }
}
