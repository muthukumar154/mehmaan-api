import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import './instrument';
import * as Sentry from '@sentry/nestjs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { toNodeHandler } from 'better-auth/node';
import { json, urlencoded } from 'express';
import type { Express, Request } from 'express';
import { AppModule } from './app.module';
import { auth } from './auth/auth';
import { ConfigService } from './config/config.service';

const BODY_LIMIT = '15mb';
const AUTH_PATH_PREFIX = '/api/auth';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create(AppModule, {
    logger: ['log', 'warn', 'error', 'debug'],
    bodyParser: false,
  });

  const config = app.get(ConfigService);

  app.enableCors({
    origin: config.corsOrigins.length ? config.corsOrigins : false,
    credentials: true,
  });

  const expressApp = app.getHttpAdapter().getInstance() as Express;

  // Better Auth needs the raw request body, so it is mounted before the
  // Nest/Express JSON parsers.
  const betterAuthHandler = toNodeHandler(auth);
  expressApp.use((req, res, next) => {
    if (!req.path.startsWith(AUTH_PATH_PREFIX)) return next();
    return betterAuthHandler(req, res);
  });

  // Session-scoped responses must never be served from a URL-keyed cache.
  expressApp.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.use(
    json({
      limit: BODY_LIMIT,
      verify: (req: Request & { rawBody?: Buffer }, _res, buf: Buffer) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: BODY_LIMIT }));

  app.enableShutdownHooks();

  await app.listen(config.port);
  logger.log(`Mehmaan API listening on port ${config.port} (${config.env.NODE_ENV})`);
}

process.on('unhandledRejection', (reason: unknown) => {
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)), {
    extra: { source: 'unhandledRejection' },
  });
});

process.on('uncaughtException', (error: Error) => {
  Sentry.captureException(error, { extra: { source: 'uncaughtException' } });
  void Sentry.flush(2_000).finally(() => process.exit(1));
});

bootstrap().catch((error: unknown) => {
  console.error('Fatal startup error:', error);
  Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
    extra: { source: 'bootstrapFailure' },
  });
  void Sentry.flush(2_000).finally(() => process.exit(1));
});
