import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { PermanentJobError } from './errors';

/**
 * In-process job queue worker.
 *
 * The pilot runs one process, so a 2-second poll is simpler and cheaper than a
 * broker. Jobs are processed one at a time, oldest first: a guest's second
 * message can never overtake their first, and a slow model call cannot spawn
 * ten parallel completions for the same conversation.
 *
 * Scaling out means every process polling the shared collection, which is why
 * `claim` is an atomic state transition and every job carries an idempotency
 * key. That is enough for the pilot and keeps the deploy unit small.
 */

export const JOB_DISPATCHER = Symbol('JOB_DISPATCHER');

export interface JobEnvelope {
  id: string;
  type: string;
  payload: unknown;
}

export interface JobDispatcher {
  handle(job: JobEnvelope): Promise<void>;
}

const POLL_INTERVAL_MS = 2_000;
const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
/** Delays after attempt 1, 2, 3 and 4. Attempt 5 gives up. */
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];
const MAX_JOBS_PER_TICK = 25;

@Injectable()
export class JobWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobWorker.name);
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly jobs: OutboxJobRepository,
    @Inject(JOB_DISPATCHER) private readonly dispatcher: JobDispatcher,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.drain();
    }, POLL_INTERVAL_MS);
    // Never keep a short-lived process (scripts, evals) alive just for the poll.
    this.timer.unref?.();
    this.logger.log(`Job worker polling every ${POLL_INTERVAL_MS / 1_000}s`);
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Runs the next batch. Exposed for tests and the live verification script. */
  async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;

    try {
      await this.jobs.releaseExpired(new Date());

      for (let processed = 0; processed < MAX_JOBS_PER_TICK; processed += 1) {
        const [next] = await this.jobs.listDue(1);
        if (!next) return;
        await this.runJob(next.id, next.type, next.payload, next.attempts);
      }
    } catch (error) {
      this.logger.error(`Job worker poll failed: ${(error as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async runJob(
    id: string,
    type: string,
    payload: unknown,
    previousAttempts: number,
  ): Promise<void> {
    const leaseUntil = new Date(Date.now() + LEASE_MS);
    if (!(await this.jobs.claim(id, leaseUntil))) return;

    try {
      await this.dispatcher.handle({ id, type, payload });
      await this.jobs.complete(id);
    } catch (error) {
      const attempts = previousAttempts + 1;
      const permanent = error instanceof PermanentJobError;
      const reason = describe(error);

      if (permanent || attempts >= MAX_ATTEMPTS) {
        this.logger.error(
          `Job ${id} (${type}) failed permanently after ${attempts} attempt(s): ${reason}`,
        );
      } else {
        this.logger.warn(
          `Job ${id} (${type}) failed (attempt ${attempts}/${MAX_ATTEMPTS}): ${reason}`,
        );
      }

      await this.jobs.fail({
        id,
        error: reason,
        // A permanent failure is marked exhausted so it is not retried.
        attempts: permanent ? MAX_ATTEMPTS : attempts,
        nextAttemptAt: new Date(Date.now() + backoffFor(attempts)),
      });
    }
  }
}

function backoffFor(attempts: number): number {
  return BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
}

function describe(error: unknown): string {
  if (error instanceof PermanentJobError) {
    return `${error.reason}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
