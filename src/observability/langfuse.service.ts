import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { startTracing, stopTracing, type TracingOptions } from './tracing';

type TracingConfig = Pick<
  ConfigService,
  | 'langfusePublicKey'
  | 'langfuseSecretKey'
  | 'langfuseBaseUrl'
  | 'langfuseEnvironment'
  | 'langfuseSampleRate'
  | 'appRelease'
>;

/** What tracing starts with; null without keys. */
export function tracingOptions(config: TracingConfig): TracingOptions | null {
  const publicKey = config.langfusePublicKey;
  const secretKey = config.langfuseSecretKey;
  if (!publicKey || !secretKey) return null;
  return {
    publicKey,
    secretKey,
    baseUrl: config.langfuseBaseUrl,
    environment: config.langfuseEnvironment,
    sampleRate: config.langfuseSampleRate,
    release: config.appRelease,
  };
}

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
    const options = tracingOptions(this.config);
    if (!options) {
      this.logger.warn('Langfuse keys are not set — tracing disabled.');
      return;
    }
    try {
      startTracing(options);
      const release = options.release ? `, ${options.release}` : '';
      this.logger.log(`Langfuse tracing enabled (${options.environment}${release}).`);
    } catch (error) {
      this.logger.error(`Langfuse tracing could not start: ${(error as Error).message}`);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await stopTracing();
  }
}
