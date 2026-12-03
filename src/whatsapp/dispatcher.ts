import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { PermanentJobError } from '../jobs/errors';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { WhatsAppInboundService } from './inbound.service';
import { WhatsAppSendService } from './send.service';
import { WhatsAppStatusService } from './status.service';
import {
  WHATSAPP_INBOUND_JOB,
  WHATSAPP_SEND_JOB,
  WHATSAPP_STATUS_JOB,
  inboundJobSchema,
  sendJobSchema,
  statusJobSchema,
} from './jobs';

/**
 * Registers the WhatsApp job types with the global worker.
 *
 * Payloads are validated on the way in: a job drafted by an older deploy (or a
 * malformed row) fails permanently and visibly instead of half-processing.
 */
@Injectable()
export class WhatsAppJobDispatcher implements OnModuleInit {
  private readonly logger = new Logger(WhatsAppJobDispatcher.name);

  constructor(
    private readonly registry: JobDispatcherRegistry,
    private readonly inbound: WhatsAppInboundService,
    private readonly send: WhatsAppSendService,
    private readonly status: WhatsAppStatusService,
  ) {}

  onModuleInit(): void {
    this.registry.register(WHATSAPP_INBOUND_JOB, (payload) =>
      this.inbound.handle(parseJob(inboundJobSchema, payload, WHATSAPP_INBOUND_JOB)),
    );

    this.registry.register(WHATSAPP_SEND_JOB, (payload) =>
      this.send.handle(parseJob(sendJobSchema, payload, WHATSAPP_SEND_JOB)),
    );

    this.registry.register(WHATSAPP_STATUS_JOB, (payload) =>
      this.status.handle(parseJob(statusJobSchema, payload, WHATSAPP_STATUS_JOB)),
    );

    this.logger.log('WhatsApp job handlers registered');
  }
}

function parseJob<T>(schema: z.ZodType<T>, payload: unknown, type: string): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new PermanentJobError(
      'invalid_job_payload',
      `${type}: ${result.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return result.data;
}
