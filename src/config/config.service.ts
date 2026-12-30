import { Injectable, Logger } from '@nestjs/common';
import { clean, envSchema, type Env } from './env.schema';

const DEV_MONGO_URL = 'mongodb://127.0.0.1:27017/mehmaan';
const DEV_KB_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/mehmaan';
const DEV_AUTH_SECRET = 'dev-insecure-secret-change-me';

@Injectable()
export class ConfigService {
  private readonly logger = new Logger(ConfigService.name);
  readonly env: Env;

  constructor() {
    const parsed = envSchema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`Invalid environment: ${parsed.error.message}`);
    }
    this.env = parsed.data;
    this.assertProductionConfig();
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === 'production';
  }

  get port(): number {
    return this.env.PORT;
  }

  /**
   * Public address of this API, used for webhook and media links. Locally it is
   * the ngrok tunnel the dev launcher started; on a server, APP_BASE_URL.
   */
  get appBaseUrl(): string {
    const tunnel = this.isProduction ? undefined : clean(this.env.PUBLIC_TUNNEL_URL);
    return (tunnel ?? clean(this.env.APP_BASE_URL) ?? `http://localhost:${this.port}`).replace(
      /\/+$/,
      '',
    );
  }

  /** Local disk folder for uploaded content files (dev storage). */
  get uploadDir(): string {
    return clean(this.env.UPLOAD_DIR) ?? '.runtime/uploads';
  }

  get storageDriver(): 'local' | 'supabase' {
    return this.env.STORAGE_DRIVER;
  }

  /** Null unless both the project URL and the service-role key are set. */
  get supabaseStorage(): { url: string; serviceRoleKey: string; bucket: string } | null {
    const url = clean(this.env.SUPABASE_URL)?.replace(/\/+$/, '');
    const serviceRoleKey = clean(this.env.SUPABASE_SERVICE_ROLE_KEY);
    if (!url || !serviceRoleKey) return null;
    return {
      url,
      serviceRoleKey,
      bucket: clean(this.env.SUPABASE_STORAGE_BUCKET) ?? 'mehmaan-media',
    };
  }

  /** Public URL of an uploaded file, as guests and Meta fetch it. */
  mediaUrl(fileId: string, name: string): string {
    const base = this.appBaseUrl.replace(/\/+$/, '');
    return `${base}/media/${fileId}/${encodeURIComponent(name)}`;
  }

  /**
   * Where staff read the workspace. Falls back to the first allowed CORS origin,
   * which is the web app in every environment we run, then to the local dev
   * port. Never the API base: an enquiry email must not link to the API host.
   */
  /** The real-estate desk, for links in lead emails. */
  get realtyWebUrl(): string {
    return clean(this.env.REALTY_WEB_URL) ?? this.webBaseUrl;
  }

  get webBaseUrl(): string {
    return clean(this.env.WEB_BASE_URL) ?? this.corsOrigins[0] ?? 'http://localhost:3001';
  }

  /** Origin guests open the booking form on; never a localhost the phone cannot reach. */
  get bookingPageBaseUrl(): string {
    return (clean(this.env.BOOKING_PAGE_BASE_URL) ?? this.appBaseUrl).replace(/\/+$/, '');
  }

  get webProxy(): boolean {
    return this.env.WEB_PROXY;
  }

  get corsOrigins(): string[] {
    return (clean(this.env.CORS_ORIGIN) ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
  }

  // ── Mongo ──────────────────────────────────────────────────────────
  /** URL used by the Prisma client. Falls back to a local placeholder so the
   *  app can boot (and typecheck) before credentials exist. */
  get mongoUrl(): string {
    return clean(this.env.MONGODB_URL) ?? DEV_MONGO_URL;
  }

  get isMongoConfigured(): boolean {
    return Boolean(clean(this.env.MONGODB_URL));
  }

  // ── Supabase / KB ──────────────────────────────────────────────────
  get kbUrl(): string {
    return clean(this.env.KB_DATABASE_URL) ?? DEV_KB_URL;
  }

  get kbDirectUrl(): string {
    return clean(this.env.KB_DIRECT_URL) ?? this.kbUrl;
  }

  get isKbConfigured(): boolean {
    return Boolean(clean(this.env.KB_DATABASE_URL));
  }

  // ── Auth ───────────────────────────────────────────────────────────
  get authSecret(): string {
    const secret = clean(this.env.BETTER_AUTH_SECRET);
    if (!secret && this.isProduction) {
      throw new Error('BETTER_AUTH_SECRET is required in production.');
    }
    return secret ?? DEV_AUTH_SECRET;
  }

  get authUrl(): string {
    return clean(this.env.BETTER_AUTH_URL) ?? this.appBaseUrl;
  }

  // ── Models ─────────────────────────────────────────────────────────
  get llmProvider(): 'auto' | 'openai' | 'gemini' | 'fake' {
    return this.env.LLM_PROVIDER;
  }

  get llmModel(): string | undefined {
    return clean(this.env.LLM_MODEL);
  }

  get llmTemperature(): number {
    return this.env.LLM_TEMPERATURE;
  }

  get llmFallbackProvider(): 'openai' | 'gemini' {
    return this.env.LLM_FALLBACK_PROVIDER;
  }

  get embeddingModel(): string {
    return this.env.EMBEDDING_MODEL;
  }

  get embeddingProvider(): 'auto' | 'openai' | 'fake' {
    return this.env.EMBEDDING_PROVIDER;
  }

  /** The photo model service for shop image search; null turns it off. */
  get imageEmbed(): { url: string; key: string } | null {
    const url = this.env.IMAGE_EMBED_URL;
    return url ? { url: url.replace(/\/+$/, ''), key: this.env.IMAGE_EMBED_KEY ?? '' } : null;
  }

  /** Explicit cosine floor for vector-only matches; null means provider default. */
  get kbMinSimilarity(): number | null {
    return this.env.KB_MIN_SIMILARITY ?? null;
  }

  get kbIngestWorkerEnabled(): boolean {
    return this.env.KB_INGEST_WORKER_ENABLED;
  }

  get kbAnswerCacheEnabled(): boolean {
    return this.env.KB_ANSWER_CACHE_ENABLED;
  }

  get kbCacheSimilarity(): number {
    return this.env.KB_CACHE_SIMILARITY;
  }

  get kbCacheTtlDays(): number {
    return this.env.KB_CACHE_TTL_DAYS;
  }

  get openAiApiKey(): string | undefined {
    return clean(this.env.OPENAI_API_KEY);
  }

  /** Calls answered by voice: the Gemini Live model and the free-tier limits. */
  get voice(): { model: string; dailyCalls: number; maxConcurrent: number } {
    return {
      model: this.env.VOICE_LIVE_MODEL,
      dailyCalls: this.env.VOICE_DAILY_CALLS,
      maxConcurrent: this.env.VOICE_MAX_CONCURRENT,
    };
  }

  get geminiApiKey(): string | undefined {
    return clean(this.env.GEMINI_API_KEY);
  }

  // ── Secrets ────────────────────────────────────────────────────────
  get hotelConfigEncryptionKey(): string | undefined {
    return clean(this.env.HOTEL_CONFIG_ENCRYPTION_KEY);
  }

  // ── Email ────────────────────────────────────────────────────────────────
  /** False when any of host/user/pass/from is missing; mail stays queued. */
  get isSmtpConfigured(): boolean {
    return Boolean(
      clean(this.env.SMTP_HOST) &&
      clean(this.env.SMTP_USER) &&
      clean(this.env.SMTP_PASS) &&
      clean(this.env.SMTP_FROM),
    );
  }

  get smtp() {
    return {
      host: clean(this.env.SMTP_HOST) ?? '',
      port: this.env.SMTP_PORT,
      // Implicit TLS on 465, STARTTLS on 587.
      secure: this.env.SMTP_PORT === 465,
      user: clean(this.env.SMTP_USER) ?? '',
      pass: clean(this.env.SMTP_PASS) ?? '',
      from: clean(this.env.SMTP_FROM) ?? '',
    };
  }

  // ── WhatsApp ───────────────────────────────────────────────────────
  get whatsappAppSecret(): string | undefined {
    return clean(this.env.WHATSAPP_APP_SECRET);
  }

  get whatsappVerifyToken(): string | undefined {
    return clean(this.env.WHATSAPP_VERIFY_TOKEN);
  }

  get whatsappApiVersion(): string {
    return this.env.WHATSAPP_API_VERSION;
  }

  /** Djubo Direct API root; `/availability` is appended. */
  get djuboBaseUrl(): string {
    return this.env.DJUBO_BASE_URL.replace(/\/+$/, '');
  }

  get whatsappGraphBase(): string {
    return this.env.WHATSAPP_GRAPH_BASE.replace(/\/+$/, '');
  }

  // ── Meta app ───────────────────────────────────────────────────────
  /**
   * The Meta app for businesses that have not saved their own in the console.
   * Read it through MetaAppService.
   */
  get metaAppId(): string | undefined {
    return clean(this.env.META_APP_ID) ?? clean(this.env.WHATSAPP_APP_ID);
  }

  get metaAppSecret(): string | undefined {
    return clean(this.env.META_APP_SECRET) ?? this.whatsappAppSecret;
  }

  // ── Instagram (Unified Login) ──────────────────────────────────────
  get instagramVerifyToken(): string | undefined {
    return clean(this.env.INSTAGRAM_VERIFY_TOKEN);
  }

  get instagramApiVersion(): string {
    return this.env.INSTAGRAM_API_VERSION;
  }

  /** Unified Login calls graph.facebook.com, the same host as WhatsApp. */
  get instagramGraphBase(): string {
    return this.whatsappGraphBase;
  }

  // ── Observability ──────────────────────────────────────────────────
  get sentryDsn(): string | undefined {
    return clean(this.env.SENTRY_DSN);
  }

  get sentryEnvironment(): string {
    return clean(this.env.SENTRY_ENVIRONMENT) ?? this.env.NODE_ENV;
  }

  get sentryTracesSampleRate(): number {
    return this.env.SENTRY_TRACES_SAMPLE_RATE;
  }

  get langfusePublicKey(): string | undefined {
    return clean(this.env.LANGFUSE_PUBLIC_KEY);
  }

  get langfuseSecretKey(): string | undefined {
    return clean(this.env.LANGFUSE_SECRET_KEY);
  }

  get langfuseBaseUrl(): string | undefined {
    return clean(this.env.LANGFUSE_BASE_URL);
  }

  get langfuseEnvironment(): string {
    return this.env.LANGFUSE_TRACING_ENVIRONMENT ?? this.env.NODE_ENV;
  }

  /** The deployed version, set at build time; traces are compared by it. */
  get appRelease(): string | undefined {
    return this.env.APP_RELEASE;
  }

  get langfuseSampleRate(): number {
    return this.env.LANGFUSE_SAMPLE_RATE;
  }

  get langfuseJudgeSampleRate(): number {
    return this.env.LANGFUSE_JUDGE_SAMPLE_RATE;
  }

  private assertProductionConfig(): void {
    if (!this.isProduction) {
      if (!clean(this.env.MONGODB_URL)) {
        this.logger.warn('MONGODB_URL is not set — using a local placeholder URL.');
      }
      if (!clean(this.env.KB_DATABASE_URL)) {
        this.logger.warn('KB_DATABASE_URL is not set — using a local placeholder URL.');
      }
      if (!clean(this.env.BETTER_AUTH_SECRET)) {
        this.logger.warn('BETTER_AUTH_SECRET is not set — using an insecure dev secret.');
      }
      return;
    }

    const required = [
      'MONGODB_URL',
      'KB_DATABASE_URL',
      'BETTER_AUTH_SECRET',
      'HOTEL_CONFIG_ENCRYPTION_KEY',
    ] as const;
    const missing = required.filter((key) => !clean(process.env[key]));
    if (missing.length) {
      throw new Error(`Missing required production env: ${missing.join(', ')}`);
    }
  }
}
