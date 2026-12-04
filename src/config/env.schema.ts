import { z } from 'zod';

/**
 * Environment contract for the API. Optional values are validated for shape
 * only: a missing secret must degrade the related feature, never crash boot.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),

  APP_BASE_URL: z.string().optional(),
  // Public URL of the dashboard. Enquiry emails link here; the API base is a
  // different origin in production, so they cannot share one setting.
  WEB_BASE_URL: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),

  BETTER_AUTH_SECRET: z.string().optional(),
  BETTER_AUTH_URL: z.string().optional(),

  MONGODB_URL: z.string().optional(),
  KB_DATABASE_URL: z.string().optional(),
  KB_DIRECT_URL: z.string().optional(),

  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  LLM_PROVIDER: z.enum(['auto', 'openai', 'gemini', 'fake']).default('auto'),
  LLM_MODEL: z.string().optional(),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),
  LLM_FALLBACK_PROVIDER: z.enum(['openai', 'gemini']).default('gemini'),
  EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  EMBEDDING_PROVIDER: z.enum(['auto', 'openai', 'fake']).default('auto'),

  HOTEL_CONFIG_ENCRYPTION_KEY: z.string().optional(),

  // Outbound email (front-desk enquiry notifications). Missing values leave
  // the queue intact rather than failing a guest turn.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(465),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),

  // WhatsApp Cloud API. The app secret signs webhooks and the verify token
  // answers Meta's subscription handshake; both are app-wide, not per hotel.
  // Per-hotel access tokens live encrypted in `hotel_secrets`.
  WHATSAPP_APP_SECRET: z.string().optional(),
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  WHATSAPP_API_VERSION: z.string().default('v21.0'),
  WHATSAPP_GRAPH_BASE: z.string().default('https://graph.facebook.com'),

  // The Meta app ("adas") that owns WhatsApp and Instagram. Falls back to
  // WHATSAPP_APP_ID / WHATSAPP_APP_SECRET, which name the same app.
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  WHATSAPP_APP_ID: z.string().optional(),

  // Instagram API with Unified Login: graph.facebook.com, Business Integration
  // System User tokens, webhooks on the Meta app's `instagram` object.
  INSTAGRAM_VERIFY_TOKEN: z.string().optional(),
  INSTAGRAM_API_VERSION: z.string().default('v25.0'),

  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),

  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_BASE_URL: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

/** Treat an empty string from `.env` as "not set". */
export function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
