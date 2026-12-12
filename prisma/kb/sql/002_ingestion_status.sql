-- Mehmaan AI — async ingestion: source status and job scheduling.
-- Additive and guarded: safe to re-run. Apply with:
--   pnpm kb:apply-schema
--
-- `active` still decides what retrieval can see. `status` says where a version
-- is in its life, so staff can see a document that is still being processed
-- or that failed, and why:
--   processing  queued or being chunked/embedded; never retrievable
--   active      the live version of its key
--   failed      gave up; failure_reason says why
--   superseded  a newer version of the same key replaced it
--   removed     staff deleted the key

ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS failure_reason text;

-- Rows written before this file existed: anything not live was replaced or
-- removed. Re-running is a no-op because only inactive rows still marked
-- 'active' match.
UPDATE knowledge_sources SET status = 'superseded' WHERE NOT active AND status = 'active';

CREATE INDEX IF NOT EXISTS knowledge_sources_hotel_key_version_idx
  ON knowledge_sources (hotel_id, external_key, version DESC);

ALTER TABLE knowledge_ingestion_jobs
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE knowledge_ingestion_jobs
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 3;

CREATE INDEX IF NOT EXISTS knowledge_ingestion_jobs_due_idx
  ON knowledge_ingestion_jobs (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS knowledge_ingestion_jobs_source_idx
  ON knowledge_ingestion_jobs (source_id);

-- Answer cache: the whole reply decision (intent, options, CTA), so a cached
-- reply goes out exactly as the original did, not just its text. Plus a hit
-- counter for the dashboard and for tuning the similarity threshold.
ALTER TABLE knowledge_answer_cache ADD COLUMN IF NOT EXISTS decision jsonb;
ALTER TABLE knowledge_answer_cache ADD COLUMN IF NOT EXISTS hits integer NOT NULL DEFAULT 0;
-- The hourly retention purge deletes by expiry across all hotels.
CREATE INDEX IF NOT EXISTS knowledge_answer_cache_expires_idx
  ON knowledge_answer_cache (expires_at);
