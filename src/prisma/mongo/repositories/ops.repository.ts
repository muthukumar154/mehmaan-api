import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AuditLog,
  DemoRequest,
  KnowledgeGap,
  Prisma,
  WebhookEvent,
} from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

/**
 * Webhook idempotency. Meta retries aggressively, so the (provider, eventId)
 * unique index is the guard: a duplicate delivery returns `created: false`
 * and the caller acks without reprocessing.
 *
 * `queue` is what the caller acts on: true for a new event, and also for a
 * redelivery of one that was recorded but never processed (the process died
 * between recording and enqueueing). Re-enqueueing is safe because jobs are
 * idempotent by key, so a job that does exist is not created twice.
 */
@Injectable()
export class WebhookEventRepository {
  private readonly client = mongoClient;

  async recordOnce(input: {
    provider: string;
    eventId: string;
    hotelId?: string | null;
    payload?: Prisma.InputJsonValue;
  }): Promise<{ event: WebhookEvent; created: boolean; queue: boolean }> {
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
      return { event, created: true, queue: true };
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.client.webhookEvent.findUnique({
          where: { provider_eventId: { provider: input.provider, eventId: input.eventId } },
        });
        if (existing) {
          return { event: existing, created: false, queue: existing.status === 'received' };
        }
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
    const now = new Date();
    const existing = await this.client.knowledgeGap.findUnique({
      where: { hotelId_hash: { hotelId: input.hotelId, hash: input.hash } },
      select: { status: true },
    });
    // The bot could not answer even though staff answered this question: the
    // answer did not help. Reopen it for review; the published answer stays
    // live meanwhile, and its text is kept as the draft to improve.
    const reasked = existing?.status === 'answered';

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
        lastAskedAt: now,
        question: input.question,
        ...(reasked ? { status: 'open', reaskedAt: now } : {}),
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

  findById(id: string): Promise<KnowledgeGap | null> {
    return this.client.knowledgeGap.findUnique({ where: { id } });
  }

  countOpen(hotelId: string): Promise<number> {
    return this.client.knowledgeGap.count({ where: { hotelId, status: 'open' } });
  }

  async dismiss(id: string): Promise<void> {
    await this.client.knowledgeGap.update({ where: { id }, data: { status: 'dismissed' } });
  }

  async markAnswered(
    id: string,
    resolvedSourceId: string,
    answer?: { text: string; by: string | null },
  ): Promise<void> {
    await this.client.knowledgeGap.update({
      where: { id },
      data: {
        status: 'answered',
        resolvedSourceId,
        reaskedAt: null,
        ...(answer ? { answer: answer.text, answeredBy: answer.by, answeredAt: new Date() } : {}),
      },
    });
  }

  /** Back to the open list; the answer text is kept as a draft. */
  async reopen(id: string): Promise<void> {
    await this.client.knowledgeGap.update({
      where: { id },
      data: { status: 'open', resolvedSourceId: null },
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

/** Demo requests from the marketing site; platform admins work through them. */
@Injectable()
export class DemoRequestRepository {
  private readonly client = mongoClient;

  create(data: Omit<Prisma.DemoRequestCreateInput, 'id'>): Promise<DemoRequest> {
    return this.client.demoRequest.create({
      data: { id: randomUUID().replace(/-/g, ''), ...data },
    });
  }

  list(params: { status?: string; take?: number } = {}): Promise<DemoRequest[]> {
    return this.client.demoRequest.findMany({
      where: params.status ? { status: params.status } : {},
      orderBy: { createdAt: 'desc' },
      take: params.take ?? 100,
    });
  }

  findById(id: string): Promise<DemoRequest | null> {
    return this.client.demoRequest.findUnique({ where: { id } });
  }

  setStatus(id: string, status: string): Promise<DemoRequest> {
    return this.client.demoRequest.update({ where: { id }, data: { status } });
  }

  countNew(): Promise<number> {
    return this.client.demoRequest.count({ where: { status: 'new' } });
  }
}
