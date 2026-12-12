import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { DocumentParseError } from './document-parser';
import { IngestionService } from './ingestion.service';
import { KnowledgeRepository, type ClaimedJob } from './knowledge.repository';

/**
 * Drains `knowledge_ingestion_jobs`.
 *
 * Deliberately separate from the Mongo job worker: that one runs one job at a
 * time so guest replies stay in order, and a 300-chunk document must never sit
 * in front of a guest's message. One KB job runs at a time here too, which
 * bounds embedding spend and keeps the session pooler quiet.
 *
 * Jobs are claimed with a lease. A long document renews it while it works; a
 * crashed process stops renewing, and the next poll (here or in another
 * process) picks the job up again. A document that can never parse (scanned
 * PDF, too many chunks) fails at once; anything else is retried with backoff
 * before the source is marked failed for staff to see.
 */

const POLL_INTERVAL_MS = 2_000;
const LEASE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;
/** Delay after attempt 1 and 2; attempt 3 gives up (max_attempts defaults to 3). */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];

export function retryDelay(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 1), BACKOFF_MS.length) - 1];
}

/** True when retrying cannot help: the input itself is the problem. */
export function isPermanentFailure(error: unknown): boolean {
  return error instanceof DocumentParseError || error instanceof BadRequestException;
}

@Injectable()
export class KnowledgeIngestionWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(KnowledgeIngestionWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private running: Promise<void> | null = null;

  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly ingestion: IngestionService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config && !this.config.kbIngestWorkerEnabled) {
      this.logger.warn('KB_INGEST_WORKER_ENABLED=false — knowledge uploads will stay queued.');
      return;
    }
    this.schedule(POLL_INTERVAL_MS);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }

  /** Runs one hotel's due jobs now, one at a time. For scripts and evals. */
  async drain(hotelId: string, limit = 50): Promise<number> {
    let processed = 0;
    while (processed < limit) {
      const job = await this.repo.claimJob(LEASE_MS, hotelId);
      if (!job) break;
      await this.runJob(job);
      processed += 1;
    }
    return processed;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().finally(() => {
        this.running = null;
      });
    }, delay);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    let job: ClaimedJob | null = null;
    try {
      job = await this.repo.claimJob(LEASE_MS);
    } catch (error) {
      this.logger.warn(`Knowledge job claim failed: ${(error as Error).message}`);
    }
    if (job) await this.runJob(job);
    // Straight on to the next job while there is work; otherwise wait.
    this.schedule(job ? 0 : POLL_INTERVAL_MS);
  }

  /** Runs one claimed job: process, then complete or schedule a retry. Never throws. */
  async runJob(job: ClaimedJob): Promise<void> {
    const heartbeat = setInterval(() => {
      void this.repo.extendLease(job.id, LEASE_MS).catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    try {
      const outcome = await this.ingestion.processSource(job.sourceId);
      await this.repo.completeJob(job.id);
      if (outcome !== 'active') {
        this.logger.log(`Knowledge job ${job.id}: source ${job.sourceId} ${outcome}.`);
      }
    } catch (error) {
      const message = (error as Error).message || 'Processing failed.';
      const giveUp = isPermanentFailure(error) || job.attempts >= job.maxAttempts;
      await this.repo
        .failJob(job.id, message, giveUp ? null : retryDelay(job.attempts))
        .catch(() => undefined);
      if (giveUp) {
        await this.repo.markSourceFailed(job.sourceId, message).catch(() => undefined);
        this.logger.error(`Knowledge job ${job.id} failed for good: ${message}`);
      } else {
        this.logger.warn(
          `Knowledge job ${job.id} attempt ${job.attempts} failed, retrying: ${message}`,
        );
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
