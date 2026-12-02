-- 004_endpoints.sql — tables for the dashboard endpoints fixed in the
-- "SB Git must replace GitHub" pass (Dec 2026). Idempotent.
--   repo_action_settings: per-repo Actions permissions (all | local | none),
--     read/written by GET+PATCH /api/v1/repos/:owner/:repo/settings/actions.
--   user_emails: extra (non-primary) emails on an account, added via
--     POST /api/v1/settings/emails. No SMTP is configured on this server,
--     so extra emails stay unverified (verified=false) rather than faking it.

CREATE TABLE IF NOT EXISTS repo_action_settings (
  repo_id uuid PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  permissions text NOT NULL DEFAULT 'all' CHECK (permissions IN ('all', 'local', 'none')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, email)
);
-- One account per email address, case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_emails_email_lower ON user_emails (lower(email));
