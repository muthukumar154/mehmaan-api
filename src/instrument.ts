import * as Sentry from '@sentry/nestjs';

const dsn = process.env.SENTRY_DSN?.trim() || undefined;
const tracesSampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0);

// Must run before Nest (and therefore before any instrumented module) loads.
Sentry.init({
  dsn,
  environment: process.env.SENTRY_ENVIRONMENT?.trim() || process.env.NODE_ENV || 'development',
  release: process.env.SENTRY_RELEASE,
  tracesSampleRate: Number.isFinite(tracesSampleRate) ? tracesSampleRate : 0,
});
