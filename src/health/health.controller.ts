import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/decorators';
import { ConfigService } from '../config/config.service';
import { WebhookEventRepository } from '../prisma/mongo/repositories/ops.repository';
import { OutboxJobRepository } from '../prisma/mongo/repositories/outbox.repository';
import { KbPrismaService } from '../prisma/kb-prisma.service';
import { MongoPrismaService } from '../prisma/mongo-prisma.service';

type DependencyStatus = 'up' | 'down' | 'not_configured';

interface DependencyHealth {
  status: DependencyStatus;
  latencyMs?: number;
  error?: string;
}

/** Queue health is reported, but not folded into the top-level status. */
type JobsHealth =
  | {
      status: 'ok' | 'degraded';
      pending: number;
      running: number;
      failed: number;
      /** Seconds the oldest due job is late; null when the queue is empty. */
      lagSeconds: number | null;
      lastCompletedAgoSeconds: number | null;
    }
  | { status: 'unknown'; error: string };

type WebhooksHealth =
  { status: 'ok'; unroutableLast24h: number } | { status: 'unknown'; error: string };

const PING_TIMEOUT_MS = 2_500;
const BACKLOG_DEGRADED_SECONDS = 300;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

@Controller('api/health')
export class HealthController {
  constructor(
    private readonly config: ConfigService,
    private readonly mongo: MongoPrismaService,
    private readonly kb: KbPrismaService,
    private readonly jobs: OutboxJobRepository,
    private readonly webhooks: WebhookEventRepository,
  ) {}

  @Public()
  @Get()
  async check() {
    const [mongo, kb, jobs, webhooks] = await Promise.all([
      this.checkMongo(),
      this.checkKb(),
      this.checkJobs(),
      this.checkWebhooks(),
    ]);
    // Failed jobs do not make the process unhealthy: Fly would restart a
    // perfectly alive machine. They are surfaced in `jobs.status` instead.
    const ok = mongo.status === 'up' && kb.status === 'up';

    return {
      status: ok ? 'ok' : 'degraded',
      environment: this.config.env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      dependencies: { mongo, kb },
      jobs,
      webhooks,
    };
  }

  private async checkMongo(): Promise<DependencyHealth> {
    if (!this.mongo.configured) return { status: 'not_configured' };
    const startedAt = Date.now();
    try {
      await withTimeout(this.mongo.ping(), PING_TIMEOUT_MS);
      return { status: 'up', latencyMs: Date.now() - startedAt };
    } catch (error) {
      return { status: 'down', error: (error as Error).message };
    }
  }

  private async checkKb(): Promise<DependencyHealth> {
    if (!this.kb.configured) return { status: 'not_configured' };
    const startedAt = Date.now();
    try {
      await withTimeout(this.kb.ping(), PING_TIMEOUT_MS);
      return { status: 'up', latencyMs: Date.now() - startedAt };
    } catch (error) {
      return { status: 'down', error: (error as Error).message };
    }
  }

  private async checkJobs(): Promise<JobsHealth> {
    if (!this.mongo.configured) return { status: 'unknown', error: 'mongo not configured' };
    try {
      const stats = await withTimeout(this.jobs.stats(), PING_TIMEOUT_MS);
      const lagSeconds = stats.nextPendingAt
        ? Math.max(0, Math.round((Date.now() - stats.nextPendingAt.getTime()) / 1_000))
        : null;

      return {
        status:
          stats.failed > 0 || (lagSeconds !== null && lagSeconds > BACKLOG_DEGRADED_SECONDS)
            ? 'degraded'
            : 'ok',
        pending: stats.pending,
        running: stats.running,
        failed: stats.failed,
        lagSeconds,
        lastCompletedAgoSeconds: stats.lastCompletedAt
          ? Math.round((Date.now() - stats.lastCompletedAt.getTime()) / 1_000)
          : null,
      };
    } catch (error) {
      return { status: 'unknown', error: (error as Error).message };
    }
  }

  private async checkWebhooks(): Promise<WebhooksHealth> {
    if (!this.mongo.configured) return { status: 'unknown', error: 'mongo not configured' };
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1_000);
      const unroutableLast24h = await withTimeout(
        this.webhooks.countUnroutableSince(since),
        PING_TIMEOUT_MS,
      );
      return { status: 'ok', unroutableLast24h };
    } catch (error) {
      return { status: 'unknown', error: (error as Error).message };
    }
  }
}
