import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { ChannelAdapterRegistry } from '../channels/adapter.registry';
import { ChannelInboundService } from '../channels/inbound.service';
import { ChannelSendService } from '../channels/send.service';
import { PermanentJobError } from '../jobs/errors';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { WhatsAppChannelAdapter } from './adapter';
import { WhatsAppStatusService } from './status.service';
import {
  WHATSAPP_INBOUND_JOB,
  WHATSAPP_SEND_JOB,
  WHATSAPP_STATUS_JOB,
  inboundJobSchema,
  sendJobSchema,
  statusJobSchema,
  toInboundTurn,
} from './jobs';

/**
 * Registers the WhatsApp adapter and job types.
 *
 * Payloads are validated on the way in: a job drafted by an older deploy (or a
 * malformed row) fails permanently and visibly instead of half-processing.
 */
@Injectable()
export class WhatsAppJobDispatcher implements OnModuleInit {
  private readonly logger = new Logger(WhatsAppJobDispatcher.name);

  constructor(
    private readonly registry: JobDispatcherRegistry,
    private readonly adapters: ChannelAdapterRegistry,
    private readonly adapter: WhatsAppChannelAdapter,
    private readonly inbound: ChannelInboundService,
    private readonly send: ChannelSendService,
    private readonly status: WhatsAppStatusService,
  ) {}

  onModuleInit(): void {
    this.adapters.register(this.adapter);

    this.registry.register(WHATSAPP_INBOUND_JOB, (payload) =>
      this.inbound.handle(toInboundTurn(parseJob(inboundJobSchema, payload, WHATSAPP_INBOUND_JOB))),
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

export function parseJob<T>(schema: z.ZodType<T>, payload: unknown, type: string): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new PermanentJobError(
      'invalid_job_payload',
      `${type}: ${result.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return result.data;
}
