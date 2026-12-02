import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Langfuse } from 'langfuse';
import { ConfigService } from '../config/config.service';

/**
 * Langfuse Cloud client. Optional: with no keys the service is a no-op so the
 * app runs offline and evals never need network access.
 */
@Injectable()
export class LangfuseService implements OnModuleInit {
  private readonly logger = new Logger(LangfuseService.name);
  private client: Langfuse | null = null;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const publicKey = this.config.langfusePublicKey;
    const secretKey = this.config.langfuseSecretKey;
    if (!publicKey || !secretKey) {
      this.logger.warn('Langfuse keys are not set — tracing disabled.');
      return;
    }

    this.client = new Langfuse({
      publicKey,
      secretKey,
      baseUrl: this.config.langfuseBaseUrl,
    });
    this.logger.log('Langfuse tracing enabled.');
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  trace(input: { name: string; metadata?: Record<string, unknown>; userId?: string }) {
    return this.client?.trace(input) ?? null;
  }

  async flush(): Promise<void> {
    await this.client?.flushAsync();
  }
}
