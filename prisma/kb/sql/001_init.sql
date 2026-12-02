-- Mehmaan AI — knowledge base schema (Supabase Postgres).
-- Additive and guarded: safe to re-run. Apply with:
--   pnpm kb:apply-schema

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS knowledge_sources (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  hotel_id     text NOT NULL,
  type         text NOT NULL,
  title        text NOT NULL,
  external_key text NOT NULL,
  version      integer NOT NULL DEFAULT 1,
  active       boolean NOT NULL DEFAULT true,
  metadata     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_sources_hotel_external_version_key
    UNIQUE (hotel_id, external_key, version)
);

CREATE INDEX IF NOT EXISTS knowledge_sources_hotel_active_idx
  ON knowledge_sources (hotel_id, active);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id   uuid NOT NULL REFERENCES knowledge_sources (id) ON DELETE CASCADE,
  hotel_id    text NOT NULL,
  chunk_index integer NOT NULL,
  content     text NOT NULL,
  content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  embedding   vector(1536),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS knowledge_chunks_hotel_active_idx
  ON knowledge_chunks (hotel_id, active);
CREATE INDEX IF NOT EXISTS knowledge_chunks_source_idx
  ON knowledge_chunks (source_id);
CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv_idx
  ON knowledge_chunks USING gin (content_tsv);
CREATE INDEX IF NOT EXISTS knowledge_chunks_content_trgm_idx
  ON knowledge_chunks USING gin (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS knowledge_chunks_embedding_hnsw_idx
  ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS knowledge_overrides (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  hotel_id       text NOT NULL,
  title          text NOT NULL,
  body           text NOT NULL,
  effective_from timestamptz,
  effective_to   timestamptz,
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS knowledge_overrides_hotel_active_idx
  ON knowledge_overrides (hotel_id, active);

CREATE TABLE IF NOT EXISTS knowledge_answer_cache (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  hotel_id           text NOT NULL,
  language           text NOT NULL DEFAULT 'en',
  query_hash         text NOT NULL,
  normalized_question text NOT NULL,
  embedding          vector(1536),
  answer             text NOT NULL,
  context_fingerprint text NOT NULL,
  expires_at         timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_answer_cache_key
  ON knowledge_answer_cache (hotel_id, query_hash, context_fingerprint);
CREATE INDEX IF NOT EXISTS knowledge_answer_cache_expiry_idx
  ON knowledge_answer_cache (hotel_id, expires_at);

CREATE TABLE IF NOT EXISTS knowledge_ingestion_jobs (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id   uuid NOT NULL,
  hotel_id    text NOT NULL,
  status      text NOT NULL DEFAULT 'pending',
  attempts    integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS knowledge_ingestion_jobs_claim_idx
  ON knowledge_ingestion_jobs (status, lease_until);
