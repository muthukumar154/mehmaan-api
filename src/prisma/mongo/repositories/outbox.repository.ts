import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EmailOutbox, OutboxJob, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  );
}

/**
 * Durable email queue. Insert-then-send: a crash after insert still delivers,
 * and the unique idempotency key stops duplicate front-desk notifications.
 */
@Injectable()
export class EmailOutboxRepository {
  private readonly client = mongoClient;

  async enqueue(input: {
    hotelId?: string | null;
    to: string[];
    subject: string;
    templateId: string;
    payload: Prisma.InputJsonValue;
    idempotencyKey: string;
  }): Promise<EmailOutbox> {
    try {
      return await this.client.emailOutbox.create({
        data: {
          id: randomUUID().replace(/-/g, ''),
          hotelId: input.hotelId ?? null,
          to: input.to,
          subject: input.subject,
          templateId: input.templateId,
          payload: input.payload,
          idempotencyKey: input.idempotencyKey,
          nextAttemptAt: new Date(),
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.client.emailOutbox.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  findById(id: string): Promise<EmailOutbox | null> {
    return this.client.emailOutbox.findUnique({ where: { id } });
  }

  listDue(limit = 20): Promise<EmailOutbox[]> {
    return this.client.emailOutbox.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: new Date() } },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
  }

  async markSent(id: string): Promise<void> {
    await this.client.emailOutbox.update({
      where: { id },
      data: { status: 'sent', sentAt: new Date(), lastError: null },
    });
  }

  async markFailed(input: {
    id: string;
    error: string;
    attempts: number;
    nextAttemptAt: Date;
  }): Promise<void> {
    await this.client.emailOutbox.update({
      where: { id: input.id },
      data: {
        status: input.attempts >= 5 ? 'failed' : 'pending',
        attempts: input.attempts,
        lastError: input.error.slice(0, 1_000),
        nextAttemptAt: input.nextAttemptAt,
      },
    });
  }
}

/**
 * Cross-database job queue (Mongo ↔ Supabase). Supabase is the KB system of
 * record, so anything that must touch both sides is recorded here first.
 */
@Injectable()
export class OutboxJobRepository {
  private readonly client = mongoClient;

  async enqueue(input: {
    type: string;
    payload: Prisma.InputJsonValue;
    idempotencyKey: string;
  }): Promise<OutboxJob> {
    try {
      return await this.client.outboxJob.create({
        data: {
          id: randomUUID().replace(/-/g, ''),
          type: input.type,
          payload: input.payload,
          idempotencyKey: input.idempotencyKey,
          nextAttemptAt: new Date(),
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const existing = await this.client.outboxJob.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  listDue(limit = 20): Promise<OutboxJob[]> {
    return this.client.outboxJob.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: new Date() } },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
  }

  async claim(id: string, leaseUntil: Date): Promise<boolean> {
    const result = await this.client.outboxJob.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'running', leaseUntil },
    });
    return result.count === 1;
  }

  /**
   * Returns jobs whose worker died mid-run. Without this a crash during a turn
   * would leave the job `running` forever and the guest unanswered.
   */
  async releaseExpired(now: Date): Promise<number> {
    const result = await this.client.outboxJob.updateMany({
      where: { status: 'running', leaseUntil: { lt: now } },
      data: { status: 'pending', leaseUntil: null },
    });
    return result.count;
  }

  async complete(id: string): Promise<void> {
    await this.client.outboxJob.update({
      where: { id },
      data: { status: 'done', leaseUntil: null, lastError: null },
    });
  }

  async fail(input: {
    id: string;
    error: string;
    attempts: number;
    nextAttemptAt: Date;
  }): Promise<void> {
    await this.client.outboxJob.update({
      where: { id: input.id },
      data: {
        status: input.attempts >= 5 ? 'failed' : 'pending',
        attempts: input.attempts,
        lastError: input.error.slice(0, 1_000),
        nextAttemptAt: input.nextAttemptAt,
        leaseUntil: null,
      },
    });
  }
}
