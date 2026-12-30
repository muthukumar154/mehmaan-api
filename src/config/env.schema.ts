import { z } from 'zod';

/**
 * Environment contract for the API. Optional values are validated for shape
 * only: a missing secret must degrade the related feature, never crash boot.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),

  APP_BASE_URL: z.string().optional(),
  // Set by the dev launcher (pnpm start:dev) to the ngrok https URL while the tunnel
  // runs. Outside production it wins over APP_BASE_URL, so webhook and media links
  // follow the tunnel without editing .env. Ignored in production.
  PUBLIC_TUNNEL_URL: z.string().optional(),
  /** Where uploaded content files are kept (local disk storage). */
  UPLOAD_DIR: z.string().optional(),
  // Where uploaded files live: "local" (UPLOAD_DIR, the default) or "supabase"
  // (Supabase Storage, shared by every machine that uses the same project).
  STORAGE_DRIVER: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() || 'local')
    .pipe(z.enum(['local', 'supabase'])),
  // Supabase Storage: project URL, service-role key (server only, never the
  // browser) and a private bucket. Files reach guests and Meta via /media.
  SUPABASE_URL: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_STORAGE_BUCKET: z.string().optional(),
  // Public URL of the dashboard. Enquiry emails link here; the API base is a
  // different origin in production, so they cannot share one setting.
  WEB_BASE_URL: z.string().optional(),
  // The real-estate desk (apps/realty), for links in lead emails. Falls back to WEB_BASE_URL.
  REALTY_WEB_URL: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  // Public origin of the guest booking form (/book/<token>). Defaults to
  // APP_BASE_URL, where WEB_PROXY forwards the page to the web app in dev.
  BOOKING_PAGE_BASE_URL: z.string().optional(),
  // "true" forwards /book and the Next.js assets to WEB_BASE_URL, so the
  // booking page works on the API's public (ngrok) domain.
  WEB_PROXY: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === 'true'),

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
  // Shop photo search (services/image-embed). Unset: customer photos are not read.
  IMAGE_EMBED_URL: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  IMAGE_EMBED_KEY: z.string().optional(),
  // WhatsApp calls answered by Gemini Live (free tier). Unset key: calls are not answered.
  VOICE_LIVE_MODEL: z.string().default('gemini-4-live'),
  VOICE_DAILY_CALLS: z.coerce.number().int().min(0).default(20),
  VOICE_MAX_CONCURRENT: z.coerce.number().int().min(1).default(5),

  // Knowledge base. Unset KB_MIN_SIMILARITY means 0.25 for real embeddings and
  // 0 for the deterministic dev embedder, whose cosine scale is different.
  KB_MIN_SIMILARITY: z.coerce.number().min(0).max(1).optional(),
  KB_INGEST_WORKER_ENABLED: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() !== 'false'),
  KB_ANSWER_CACHE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() !== 'false'),
  KB_CACHE_SIMILARITY: z.coerce.number().min(0.5).max(1).default(0.92),
  KB_CACHE_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),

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
  DJUBO_BASE_URL: z.string().default('https://www.secure-booking-engine.com/djubo-direct'),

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
  // Tags every trace, since one Langfuse project holds all environments.
  // Defaults to NODE_ENV. Langfuse allows lowercase letters, digits, - and _.
  LANGFUSE_TRACING_ENVIRONMENT: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() || undefined)
    .pipe(
      z
        .string()
        .regex(/^(?!langfuse)[a-z0-9_-]{1,40}$/)
        .optional(),
    ),
  // Share of guest turns traced, and share of eligible replies graded by the
  // AI judge (one extra model call each; 0 turns it off).
  LANGFUSE_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
  LANGFUSE_JUDGE_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1),
  /** The deployed version, e.g. production-v1.4.0: tags Langfuse traces.
   *  Empty counts as unset: the Docker image sets it to "" when the build is
   *  given no --build-arg APP_RELEASE, and the API must still start. */
  APP_RELEASE: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined),
});

export type Env = z.infer<typeof envSchema>;

/** Treat an empty string from `.env` as "not set". */
export function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
