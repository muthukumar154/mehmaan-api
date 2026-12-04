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
    /** Jobs sharing a key are processed strictly one after another. */
    orderingKey?: string | null;
    /** Earliest time the job may run; defaults to now. */
    runAt?: Date;
  }): Promise<OutboxJob> {
    try {
      return await this.client.outboxJob.create({
        data: {
          id: randomUUID().replace(/-/g, ''),
          type: input.type,
          payload: input.payload,
          idempotencyKey: input.idempotencyKey,
          orderingKey: input.orderingKey ?? null,
          nextAttemptAt: input.runAt ?? new Date(),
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

  /**
   * Every pending job, oldest first, regardless of when it is next due.
   *
   * The worker needs the jobs that are *not* due yet as well: an older job in
   * backoff must hold back newer jobs that share its ordering key.
   */
  listPending(limit = 100): Promise<OutboxJob[]> {
    return this.client.outboxJob.findMany({
      where: { status: 'pending' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  }

  findById(id: string): Promise<OutboxJob | null> {
    return this.client.outboxJob.findUnique({ where: { id } });
  }

  /** Newest first, for the platform-admin job console. */
  async list(
    params: { status?: string; type?: string; take?: number; skip?: number } = {},
  ): Promise<{ jobs: OutboxJob[]; total: number }> {
    const where: Prisma.OutboxJobWhereInput = {
      ...(params.status ? { status: params.status } : {}),
      ...(params.type ? { type: params.type } : {}),
    };

    const [jobs, total] = await Promise.all([
      this.client.outboxJob.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: params.skip ?? 0,
        take: params.take ?? 50,
      }),
      this.client.outboxJob.count({ where }),
    ]);

    return { jobs, total };
  }

  /**
   * Cheap enough for the health check at pilot volume: four indexed counts and
   * two single-row reads, run in parallel.
   */
  async stats(): Promise<{
    pending: number;
    running: number;
    failed: number;
    nextPendingAt: Date | null;
    lastCompletedAt: Date | null;
  }> {
    const [pending, running, failed, next, last] = await Promise.all([
      this.client.outboxJob.count({ where: { status: 'pending' } }),
      this.client.outboxJob.count({ where: { status: 'running' } }),
      this.client.outboxJob.count({ where: { status: 'failed' } }),
      this.client.outboxJob.findFirst({
        where: { status: 'pending' },
        orderBy: { nextAttemptAt: 'asc' },
        select: { nextAttemptAt: true },
      }),
      this.client.outboxJob.findFirst({
        where: { status: 'done' },
        orderBy: { updatedAt: 'desc' },
        select: { updatedAt: true },
      }),
    ]);

    return {
      pending,
      running,
      failed,
      nextPendingAt: next?.nextAttemptAt ?? null,
      lastCompletedAt: last?.updatedAt ?? null,
    };
  }

  /**
   * Puts an exhausted job back in the queue. Only `failed` is accepted: a
   * pending or running job is already owned by a worker.
   */
  async retry(id: string): Promise<boolean> {
    const result = await this.client.outboxJob.updateMany({
      where: { id, status: 'failed' },
      data: {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
        leaseUntil: null,
        lastError: null,
      },
    });
    return result.count === 1;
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
