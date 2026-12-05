-- Instagram Reels news-video pipeline (design v2, IG Reels only).
-- Run once in the Supabase SQL editor. Idempotent + fully additive: it widens
-- one CHECK constraint and adds new columns/tables. Nothing is dropped except
-- the old asset_type CHECK, which is recreated as a superset.

-- ─────────────────────────────────────────────
-- 1. Reel asset type on social_media_assets
--    The base CHECK (migration_social_distribution.sql) only allows image cards.
--    A reel is one MP4 per social_post: asset_type 'instagram_reel_video'.
-- ─────────────────────────────────────────────
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'social_media_assets'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%asset_type%'
  LOOP
    EXECUTE format('ALTER TABLE social_media_assets DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE social_media_assets
  ADD CONSTRAINT social_media_assets_asset_type_check
  CHECK (asset_type IN (
    'instagram_square_card','instagram_vertical_card',
    'instagram_carousel_slide','x_card','facebook_card',
    'instagram_reel_video'
  ));

-- Video metadata. The publisher re-hashes the MP4 and compares to sha256, and
-- the human approval is bound to that same hash (reel_approvals below).
ALTER TABLE social_media_assets ADD COLUMN IF NOT EXISTS sha256        text;
ALTER TABLE social_media_assets ADD COLUMN IF NOT EXISTS duration_sec  numeric(6,2);
ALTER TABLE social_media_assets ADD COLUMN IF NOT EXISTS cover_url     text;
ALTER TABLE social_media_assets ADD COLUMN IF NOT EXISTS metadata      jsonb;   -- QA report, sources, licence manifest

-- ─────────────────────────────────────────────
-- 2. video_jobs — one row per story going through the reel pipeline
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS video_jobs (
  id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  story_id        bigint       NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  platform        text         NOT NULL DEFAULT 'instagram' CHECK (platform IN ('instagram')),
  status          text         NOT NULL DEFAULT 'QUEUED'
                  CHECK (status IN (
                    'QUEUED','RESEARCHING','AWAITING_R1','SCRIPTING','AWAITING_R2',
                    'NARRATING','RENDERING','QA_FAILED','AWAITING_APPROVAL','APPROVED',
                    'PUBLISHING','POSTED','REJECTED','DROPPED','FAILED'
                  )),
  gate_decision   jsonb,                       -- story gate output (log-only mode: recorded, not enforced)
  spent_usd       numeric(8,4) NOT NULL DEFAULT 0,
  social_post_id  uuid         REFERENCES social_posts(id) ON DELETE SET NULL,
  error_message   text,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (story_id, platform)
);
CREATE INDEX IF NOT EXISTS video_jobs_status_idx ON video_jobs (status);

-- ─────────────────────────────────────────────
-- 3. reel_approvals — recorded HUMAN approvals (R1 backstory, R2 script, R3 final video)
--    R3 binds to the exact MP4 hash + caption hash and expires.
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reel_approvals (
  id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  video_job_id    uuid         NOT NULL REFERENCES video_jobs(id) ON DELETE CASCADE,
  point           text         NOT NULL CHECK (point IN ('R1','R2','R3')),
  decision        text         NOT NULL CHECK (decision IN ('approved','rejected','changes_requested')),
  approved_sha256 text         NOT NULL,   -- packet hash (R1/R2) or MP4 hash (R3)
  caption_sha256  text,                    -- R3 only
  approver        text         NOT NULL,   -- a named human; agents never write approvals
  notes           text,
  approved_at     timestamptz  NOT NULL DEFAULT now(),
  expires_at      timestamptz
);
CREATE INDEX IF NOT EXISTS reel_approvals_job_idx ON reel_approvals (video_job_id, point);

-- ─────────────────────────────────────────────
-- 4. reel_spend_ledger — one row per paid call (mirrors lib/reels/budget.js JSONL)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reel_spend_ledger (
  id              bigserial    PRIMARY KEY,
  video_job_id    uuid         REFERENCES video_jobs(id) ON DELETE SET NULL,
  stage           text         NOT NULL,
  provider        text         NOT NULL CHECK (provider IN ('anthropic','elevenlabs','fixture')),
  model           text,
  input_tokens    int,
  output_tokens   int,
  searches        int,
  characters      int,
  usd             numeric(10,6) NOT NULL,
  created_at      timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reel_spend_ledger_month_idx ON reel_spend_ledger (created_at);

-- ─────────────────────────────────────────────
-- Verification (run manually, commented out)
-- ─────────────────────────────────────────────
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'social_media_assets_asset_type_check';
-- SELECT table_name FROM information_schema.tables WHERE table_name IN ('video_jobs','reel_approvals','reel_spend_ledger');
