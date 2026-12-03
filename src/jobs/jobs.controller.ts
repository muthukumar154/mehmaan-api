import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentActor } from '../auth/current-user.decorator';
import { RequirePermission } from '../auth/decorators';
import type { Actor } from '../auth/policy';
import type { OutboxJob } from '../generated/prisma-mongo';
import { AuditLogRepository } from '../prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';

/**
 * Platform-admin job console.
 *
 * Failed sends and inbound turns are otherwise only visible in logs. This is
 * deliberately not hotel-scoped: the operator triages the whole queue, and the
 * payload may mention another tenant. Hotel routes never expose job ids.
 */

const listQuerySchema = z.object({
  status: z.enum(['pending', 'running', 'done', 'failed']).optional(),
  type: z.string().trim().min(1).max(80).optional(),
  take: z.coerce.number().int().min(1).max(100).optional(),
  skip: z.coerce.number().int().min(0).optional(),
});

@Controller('api/jobs')
@RequirePermission('platform:manage')
export class JobsController {
  constructor(
    private readonly jobs: OutboxJobRepository,
    private readonly audit: AuditLogRepository,
  ) {}

  @Get()
  async list(@Query() query: Record<string, unknown>) {
    const parsed = listQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message);

    const { jobs, total } = await this.jobs.list(parsed.data);
    return { jobs: jobs.map(toSummary), total };
  }

  @Get('stats')
  async stats() {
    return this.jobs.stats();
  }

  @Get(':id')
  async detail(@Param('id') id: string) {
    const job = await this.jobs.findById(id);
    if (!job) throw new NotFoundException('Job not found.');
    return { job: { ...toSummary(job), payload: job.payload, idempotencyKey: job.idempotencyKey } };
  }

  @Post(':id/retry')
  async retry(@CurrentActor() actor: Actor, @Param('id') id: string) {
    const job = await this.jobs.findById(id);
    if (!job) throw new NotFoundException('Job not found.');
    if (job.status !== 'failed') {
      throw new ConflictException({
        code: 'not_retryable',
        message: `Only failed jobs can be retried; this job is ${job.status}.`,
        status: job.status,
      });
    }

    const retried = await this.jobs.retry(job.id);
    // Another operator may have retried it between the read and the update.
    if (!retried) {
      throw new ConflictException({
        code: 'not_retryable',
        message: 'The job was already retried.',
        status: 'pending',
      });
    }

    await this.audit.record({
      hotelId: payloadHotelId(job.payload),
      actorUserId: actor.userId,
      action: 'job.retry',
      targetType: 'outbox_job',
      targetId: job.id,
      metadata: { type: job.type },
    });

    const updated = await this.jobs.findById(job.id);
    return { retried: true, job: updated ? toSummary(updated) : null };
  }
}

function toSummary(job: OutboxJob) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    hotelId: payloadHotelId(job.payload),
    lastError: job.lastError,
    nextAttemptAt: job.nextAttemptAt,
    leaseUntil: job.leaseUntil,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function payloadHotelId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const hotelId = (payload as { hotelId?: unknown }).hotelId;
  return typeof hotelId === 'string' ? hotelId : null;
}
