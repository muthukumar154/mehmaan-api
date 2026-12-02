import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { kbClient } from './kb.client';

@Injectable()
export class KbPrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KbPrismaService.name);
  readonly client = kbClient;

  constructor(private readonly config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    if (!this.config.isKbConfigured) {
      this.logger.warn('Supabase KB is not configured — skipping connection.');
      return;
    }
    await this.client.$connect();
    this.logger.log('Supabase KB connected.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }

  get configured(): boolean {
    return this.config.isKbConfigured;
  }

  async ping(): Promise<void> {
    await this.client.$queryRaw`SELECT 1`;
  }
}
