import { Global, Module } from '@nestjs/common';
import { JobDispatcherRegistry } from './dispatcher.registry';
import { JobsController } from './jobs.controller';
import { JOB_DISPATCHER, JobWorker } from './worker';

/**
 * Global so every channel module can register job handlers without importing
 * the worker itself. The worker starts once, with the process.
 */
@Global()
@Module({
  controllers: [JobsController],
  providers: [
    JobDispatcherRegistry,
    {
      provide: JOB_DISPATCHER,
      useFactory: (registry: JobDispatcherRegistry) => ({
        handle: (job: { type: string; payload: unknown }) =>
          registry.dispatch(job.type, job.payload),
      }),
      inject: [JobDispatcherRegistry],
    },
    JobWorker,
  ],
  exports: [JobDispatcherRegistry],
})
export class JobsModule {}
