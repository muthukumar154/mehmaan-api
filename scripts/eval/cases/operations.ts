import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '../../../src/config/config.service';
import { HealthController } from '../../../src/health/health.controller';
import { JobsController } from '../../../src/jobs/jobs.controller';
import { KbPrismaService } from '../../../src/prisma/kb-prisma.service';
import { MongoPrismaService } from '../../../src/prisma/mongo-prisma.service';
import {
  AuditLogRepository,
  WebhookEventRepository,
} from '../../../src/prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../../../src/prisma/mongo/repositories/outbox.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { assert, assertEqual } from '../assert';

/**
 * Operator console: queue inspection, stats and manual retry.
 *
 * The interesting failure is not "does list work" but "can an exhausted job be
 * recovered without resurrecting one that a worker already owns".
 */

export const operationsCase = {
  name: 'operations',
  async run(): Promise<void> {
    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  skipped: MONGODB_URL is not set');
      return;
    }

    const config = new ConfigService();
    const jobs = new OutboxJobRepository();
    const webhooks = new WebhookEventRepository();
    const audit = new AuditLogRepository();
    const controller = new JobsController(jobs, audit);
    const health = new HealthController(
      config,
      new MongoPrismaService(config),
      new KbPrismaService(config),
      jobs,
      webhooks,
    );

    const actor = {
      userId: 'eval-operator',
      platformAdmin: true,
      memberships: [],
    };

    const stamp = Date.now();
    // A unique type keeps this run's rows separate from older failed jobs.
    const type = `eval.ops.${stamp}`;
    const createdIds: string[] = [];

    try {
      const before = await jobs.stats();

      const failedJob = await jobs.enqueue({
        type,
        payload: { hotelId: 'eval-hotel-x', messageId: 'm1' },
        idempotencyKey: `${type}:failed`,
      });
      createdIds.push(failedJob.id);
      await jobs.fail({
        id: failedJob.id,
        error: 'Meta rejected the message',
        attempts: 5,
        nextAttemptAt: new Date(Date.now() - 60_000),
      });

      const pendingJob = await jobs.enqueue({
        type,
        payload: { hotelId: 'eval-hotel-x', messageId: 'm2' },
        idempotencyKey: `${type}:pending`,
      });
      createdIds.push(pendingJob.id);

      const doneJob = await jobs.enqueue({
        type,
        payload: { hotelId: 'eval-hotel-x', messageId: 'm3' },
        idempotencyKey: `${type}:done`,
      });
      createdIds.push(doneJob.id);
      await jobs.complete(doneJob.id);

      const after = await jobs.stats();
      assert(after.failed >= before.failed + 1, 'stats count the failed job');
      assert(after.pending >= before.pending + 1, 'stats count the pending job');
      assert(after.lastCompletedAt, 'stats carry the last completion time');

      // ── Listing and filters ──────────────────────────────────────────
      let page = await controller.list({ type });
      assertEqual(page.total, 3, 'all three jobs listed');
      assertEqual(page.jobs.length, 3, 'page holds three rows');

      page = await controller.list({ type, status: 'failed' });
      assertEqual(page.total, 1, 'status filter');
      assertEqual(page.jobs[0].id, failedJob.id, 'failed job returned');
      assertEqual(page.jobs[0].hotelId, 'eval-hotel-x', 'hotelId lifted from the payload');
      assertEqual(page.jobs[0].lastError, 'Meta rejected the message', 'error is visible');

      page = await controller.list({ type, take: 1, skip: 1 });
      assertEqual(page.total, 3, 'total ignores pagination');
      assertEqual(page.jobs.length, 1, 'pagination limits the page');

      let badQuery: unknown;
      try {
        await controller.list({ status: 'exploded' });
      } catch (error) {
        badQuery = error;
      }
      assert(badQuery instanceof BadRequestException, 'unknown status is a 400');

      // ── Detail ──────────────────────────────────────────────────────
      const detail = await controller.detail(failedJob.id);
      assertEqual(detail.job.id, failedJob.id, 'detail returns the job');
      assertEqual(
        (detail.job.payload as { messageId?: string }).messageId,
        'm1',
        'detail includes the payload',
      );

      let missing: unknown;
      try {
        await controller.detail(randomUUID().replace(/-/g, ''));
      } catch (error) {
        missing = error;
      }
      assert(missing instanceof NotFoundException, 'unknown job is a 404');

      // ── Retry ───────────────────────────────────────────────────────
      const retried = await controller.retry(actor, failedJob.id);
      assertEqual(retried.retried, true, 'failed job retried');
      const reset = await jobs.findById(failedJob.id);
      assertEqual(reset?.status, 'pending', 'retry returns the job to the queue');
      assertEqual(reset?.attempts, 0, 'retry resets attempts');
      assertEqual(reset?.lastError, null, 'retry clears the error');

      const log = await mongoClient.auditLog.findFirst({
        where: { targetType: 'outbox_job', targetId: failedJob.id },
      });
      assertEqual(log?.action, 'job.retry', 'retry is audited');
      assertEqual(log?.actorUserId, actor.userId, 'audit names the operator');

      let notRetryable: unknown;
      try {
        await controller.retry(actor, pendingJob.id);
      } catch (error) {
        notRetryable = error;
      }
      assert(notRetryable instanceof ConflictException, 'pending job is not retryable');
      assertEqual(
        (notRetryable.getResponse() as { code?: string }).code,
        'not_retryable',
        '409 carries the not_retryable code',
      );

      let unknownRetry: unknown;
      try {
        await controller.retry(actor, randomUUID().replace(/-/g, ''));
      } catch (error) {
        unknownRetry = error;
      }
      assert(unknownRetry instanceof NotFoundException, 'unknown retry is a 404');

      // The second retry of the same job now sees a pending job.
      let doubleRetry: unknown;
      try {
        await controller.retry(actor, failedJob.id);
      } catch (error) {
        doubleRetry = error;
      }
      assert(doubleRetry instanceof ConflictException, 'double retry is rejected');

      // ── Health reports the queue without going unhealthy ────────────
      const body = await health.check();
      assert(
        body.jobs.status === 'ok' ||
          body.jobs.status === 'degraded' ||
          body.jobs.status === 'unknown',
        'health includes jobs',
      );
      if (body.jobs.status !== 'unknown') {
        assertEqual(typeof body.jobs.pending, 'number', 'health reports pending jobs');
        assertEqual(typeof body.jobs.failed, 'number', 'health reports failed jobs');
      }
      if (body.webhooks.status === 'ok') {
        assertEqual(
          typeof body.webhooks.unroutableLast24h,
          'number',
          'health reports unroutable webhooks',
        );
      }
      assert(body.status === 'ok' || body.status === 'degraded', 'top-level status stays binary');

      console.log('  job list, stats, retry and health metrics verified');
    } finally {
      if (createdIds.length) {
        await mongoClient.outboxJob.deleteMany({ where: { id: { in: createdIds } } });
        await mongoClient.auditLog.deleteMany({ where: { targetId: { in: createdIds } } });
      }
    }
  },
};
