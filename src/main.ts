import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import './instrument';
import * as Sentry from '@sentry/nestjs';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { toNodeHandler } from 'better-auth/node';
import { json, raw, urlencoded } from 'express';
import type { Express, Request } from 'express';
import { AppModule } from './app.module';
import { auth } from './auth/auth';
import { ConfigService } from './config/config.service';
import { UPLOAD_TYPES } from './content/files';
import { KB_DOCUMENT_UPLOAD_TYPES } from './knowledge/document-parser';
import { proxyWebSocketUpgrades, webProxyMiddleware } from './common/web-proxy';
import type { Server } from 'node:http';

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

  // The guest booking page lives in the web app; in dev it is served through
  // the API's public (ngrok) domain. Before the body parsers, so a proxied
  // request body is still unread, and before no-store, so assets can cache.
  if (config.webProxy) {
    expressApp.use(webProxyMiddleware(config.webBaseUrl));
    proxyWebSocketUpgrades(app.getHttpServer() as Server, config.webBaseUrl);
    logger.log(`Proxying /book and web assets to ${config.webBaseUrl}`);
  }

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
  // Catalogue uploads send the file itself as the body. Only these content
  // types are read raw, and only on the admin hotel routes.
  app.use('/api/admin/hotels', raw({ type: [...UPLOAD_TYPES], limit: '21mb' }));
  // The owner's welcome photo, video or PDF (Settings).
  app.use(/^\/api\/hotels\/[^/]+\/welcome-media$/, raw({ type: [...UPLOAD_TYPES], limit: '21mb' }));
  // Room-type photos for the direct booking engine (JPEG/PNG, 5 MB each).
  app.use(
    /^\/api\/hotels\/[^/]+\/booking-engine\/photos$/,
    raw({ type: ['image/jpeg', 'image/png'], limit: '6mb' }),
  );

  // Product photos for shops, and a photo to find among them.
  app.use(
    /^\/api\/hotels\/[^/]+\/products\/(photos|search-by-photo)$/,
    raw({ type: ['image/jpeg', 'image/png'], limit: '6mb' }),
  );

  // Listing photos for real estate (the form shrinks them to JPEG first).
  app.use(
    /^\/api\/hotels\/[^/]+\/realty\/photos$/,
    raw({ type: ['image/jpeg', 'image/png'], limit: '6mb' }),
  );

  // A cropped photo for an Instagram post (JPEG, 8 MB at most).
  app.use(/^\/api\/hotels\/[^/]+\/posts\/photo$/, raw({ type: ['image/jpeg'], limit: '9mb' }));

  // Knowledge-base documents (PDF, DOCX, TXT, MD): the file is the body.
  app.use(
    /^\/api\/hotels\/[^/]+\/kb\/documents$/,
    raw({ type: [...KB_DOCUMENT_UPLOAD_TYPES], limit: '21mb' }),
  );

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
