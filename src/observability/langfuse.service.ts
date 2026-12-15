import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { startTracing, stopTracing } from './tracing';

/**
 * Turns Langfuse tracing on at boot and flushes it on shutdown. Optional: with
 * no keys nothing starts, so the app runs offline. The tracing itself is in
 * `tracing.ts`.
 */
@Injectable()
export class LangfuseService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(LangfuseService.name);

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const publicKey = this.config.langfusePublicKey;
    const secretKey = this.config.langfuseSecretKey;
    if (!publicKey || !secretKey) {
      this.logger.warn('Langfuse keys are not set — tracing disabled.');
      return;
    }
    try {
      startTracing({
        publicKey,
        secretKey,
        baseUrl: this.config.langfuseBaseUrl,
        environment: this.config.langfuseEnvironment,
        sampleRate: this.config.langfuseSampleRate,
      });
      this.logger.log(`Langfuse tracing enabled (${this.config.langfuseEnvironment}).`);
    } catch (error) {
      this.logger.error(`Langfuse tracing could not start: ${(error as Error).message}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await stopTracing();
  }
}
