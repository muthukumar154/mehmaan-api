import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ChannelAdapterRegistry } from '../channels/adapter.registry';
import { ChannelInboundService } from '../channels/inbound.service';
import { sendJobSchema } from '../channels/jobs';
import { ChannelSendService } from '../channels/send.service';
import { JobDispatcherRegistry } from '../jobs/dispatcher.registry';
import { parseJob } from '../whatsapp/dispatcher';
import { InstagramChannelAdapter } from './adapter';
import {
  INSTAGRAM_INBOUND_JOB,
  INSTAGRAM_SEND_JOB,
  instagramInboundJobSchema,
  instagramToInboundTurn,
} from './jobs';

/** Registers the Instagram adapter and job types with the shared pipeline. */
@Injectable()
export class InstagramJobDispatcher implements OnModuleInit {
  private readonly logger = new Logger(InstagramJobDispatcher.name);

  constructor(
    private readonly registry: JobDispatcherRegistry,
    private readonly adapters: ChannelAdapterRegistry,
    private readonly adapter: InstagramChannelAdapter,
    private readonly inbound: ChannelInboundService,
    private readonly send: ChannelSendService,
  ) {}

  onModuleInit(): void {
    this.adapters.register(this.adapter);

    this.registry.register(INSTAGRAM_INBOUND_JOB, (payload) =>
      this.inbound.handle(
        instagramToInboundTurn(parseJob(instagramInboundJobSchema, payload, INSTAGRAM_INBOUND_JOB)),
      ),
    );

    this.registry.register(INSTAGRAM_SEND_JOB, (payload) =>
      this.send.handle(parseJob(sendJobSchema, payload, INSTAGRAM_SEND_JOB)),
    );

    this.logger.log('Instagram job handlers registered');
  }
}
