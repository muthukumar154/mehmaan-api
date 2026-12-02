import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { mongoClient } from './mongo.client';

@Injectable()
export class MongoPrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MongoPrismaService.name);
  readonly client = mongoClient;

  constructor(private readonly config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    if (!this.config.isMongoConfigured) {
      this.logger.warn('MongoDB is not configured — skipping connection.');
      return;
    }
    await this.client.$connect();
    this.logger.log('MongoDB connected.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }

  get configured(): boolean {
    return this.config.isMongoConfigured;
  }

  async ping(): Promise<void> {
    await this.client.$runCommandRaw({ ping: 1 });
  }
}
