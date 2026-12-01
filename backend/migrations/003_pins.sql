-- SB Git — 003_pins.sql
-- Profile pinned repositories (max 6 per user, like GitHub).
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS pins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repo_id UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, repo_id)
);
CREATE INDEX IF NOT EXISTS idx_pins_user ON pins (user_id);
CREATE INDEX IF NOT EXISTS idx_pins_repo ON pins (repo_id);
CREATE INDEX IF NOT EXISTS idx_pins_user_position ON pins (user_id, position);
