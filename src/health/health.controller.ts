import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/decorators';
import { ConfigService } from '../config/config.service';
import { KbPrismaService } from '../prisma/kb-prisma.service';
import { MongoPrismaService } from '../prisma/mongo-prisma.service';

type DependencyStatus = 'up' | 'down' | 'not_configured';

interface DependencyHealth {
  status: DependencyStatus;
  latencyMs?: number;
  error?: string;
}

const PING_TIMEOUT_MS = 2_500;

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
  ) {}

  @Public()
  @Get()
  async check() {
    const [mongo, kb] = await Promise.all([this.checkMongo(), this.checkKb()]);
    const ok = mongo.status === 'up' && kb.status === 'up';

    return {
      status: ok ? 'ok' : 'degraded',
      environment: this.config.env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      dependencies: { mongo, kb },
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
}
