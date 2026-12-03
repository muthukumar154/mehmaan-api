import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuditLog, KnowledgeGap, Prisma, WebhookEvent } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/**
 * Webhook idempotency. Meta retries aggressively, so the (provider, eventId)
 * unique index is the guard: a duplicate delivery returns `created: false`
 * and the caller acks without reprocessing.
 */
@Injectable()
export class WebhookEventRepository {
  private readonly client = mongoClient;

  async recordOnce(input: {
    provider: string;
    eventId: string;
    hotelId?: string | null;
    payload?: Prisma.InputJsonValue;
  }): Promise<{ event: WebhookEvent; created: boolean }> {
    try {
      const event = await this.client.webhookEvent.create({
        data: {
          id: randomUUID().replace(/-/g, ''),
          provider: input.provider,
          eventId: input.eventId,
          hotelId: input.hotelId ?? null,
          payload: input.payload,
        },
      });
      return { event, created: true };
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.client.webhookEvent.findUnique({
          where: { provider_eventId: { provider: input.provider, eventId: input.eventId } },
        });
        if (existing) return { event: existing, created: false };
      }
      throw error;
    }
  }

  async markProcessed(id: string, error?: string): Promise<void> {
    await this.client.webhookEvent.update({
      where: { id },
      data: {
        status: error ? 'failed' : 'processed',
        processedAt: new Date(),
        error: error ? error.slice(0, 1_000) : null,
      },
    });
  }

  /** A webhook for a number id no hotel owns is dropped; make the rate visible. */
  countUnroutableSince(since: Date): Promise<number> {
    return this.client.webhookEvent.count({
      where: { status: 'unroutable', receivedAt: { gte: since } },
    });
  }

  /** The job worker knows Meta's id, not our row id. */
  async markProcessedByEventId(provider: string, eventId: string, error?: string): Promise<void> {
    await this.client.webhookEvent.updateMany({
      where: { provider, eventId },
      data: {
        status: error ? 'failed' : 'processed',
        processedAt: new Date(),
        error: error ? error.slice(0, 1_000) : null,
      },
    });
  }
}

/**
 * Unanswered questions, grouped by a normalised hash so the same question from
 * ten guests is one gap with a count, not ten rows to triage.
 */
@Injectable()
export class KnowledgeGapRepository {
  private readonly client = mongoClient;

  async record(input: {
    hotelId: string;
    question: string;
    normalized: string;
    hash: string;
    conversationId?: string | null;
  }): Promise<KnowledgeGap> {
    return this.client.knowledgeGap.upsert({
      where: { hotelId_hash: { hotelId: input.hotelId, hash: input.hash } },
      create: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: input.hotelId,
        question: input.question,
        normalized: input.normalized,
        hash: input.hash,
        conversationId: input.conversationId ?? null,
      },
      update: {
        occurrences: { increment: 1 },
        lastAskedAt: new Date(),
        question: input.question,
      },
    });
  }

  listForHotel(
    hotelId: string,
    params: { status?: string; take?: number } = {},
  ): Promise<KnowledgeGap[]> {
    return this.client.knowledgeGap.findMany({
      where: { hotelId, ...(params.status ? { status: params.status } : {}) },
      orderBy: { lastAskedAt: 'desc' },
      take: params.take ?? 50,
    });
  }

  async markAnswered(id: string, resolvedSourceId: string): Promise<void> {
    await this.client.knowledgeGap.update({
      where: { id },
      data: { status: 'answered', resolvedSourceId },
    });
  }
}

@Injectable()
export class AuditLogRepository {
  private readonly client = mongoClient;

  async record(input: {
    hotelId?: string | null;
    actorUserId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Prisma.InputJsonValue;
    ip?: string | null;
  }): Promise<AuditLog> {
    return this.client.auditLog.create({
      data: {
        id: randomUUID().replace(/-/g, ''),
        hotelId: input.hotelId ?? null,
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        ip: input.ip ?? null,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      },
    });
  }

  listForHotel(hotelId: string, take = 50): Promise<AuditLog[]> {
    return this.client.auditLog.findMany({
      where: { hotelId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}
