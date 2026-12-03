import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { PermanentJobError } from './errors';

/**
 * Type → handler registry.
 *
 * Modules register their handlers in `onModuleInit`; the worker (in a global
 * module) dispatches without knowing which channel owns which job type. That
 * keeps the worker free of WhatsApp imports and lets the next channel plug in
 * without touching this file.
 */

export type JobHandler = (payload: unknown) => Promise<void>;

@Injectable()
export class JobDispatcherRegistry implements OnApplicationBootstrap {
  private readonly logger = new Logger(JobDispatcherRegistry.name);
  private readonly handlers = new Map<string, JobHandler>();

  onApplicationBootstrap(): void {
    this.logger.log(`Registered job types: ${[...this.handlers.keys()].join(', ') || '(none)'}`);
  }

  register(type: string, handler: JobHandler): void {
    if (this.handlers.has(type)) {
      throw new Error(`A handler is already registered for job type "${type}".`);
    }
    this.handlers.set(type, handler);
  }

  async dispatch(type: string, payload: unknown): Promise<void> {
    const handler = this.handlers.get(type);
    if (!handler) {
      throw new PermanentJobError('unknown_job_type', `No handler registered for "${type}".`);
    }
    await handler(payload);
  }
}
