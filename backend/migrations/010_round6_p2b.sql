-- SB Git — ronde 6, P2-B: Code scanning + Dependabot (Tim SB Git Lanjutan).
--
-- code_scanning_alerts: temuan pemindai pola kode (SAST-lite lokal) per
-- repo + ref. Deduplikasi per (rule_id, file_path, snippet_hash) supaya
-- pergeseran nomor baris tidak membuat duplikat; state 'fixed' diisi
-- otomatis saat pemindaian ulang tidak lagi menemukan snippet yang sama.
-- dependabot_alerts: temuan pencocokan dependensi terhadap basis data
-- advisory bawaan (backend/data/advisories.json). 'fixed' diisi otomatis
-- saat dependensi tidak lagi cocok dengan advisory (versi dinaikkan atau
-- dependensi dihapus). fix_pr_number menunjuk PR perbaikan otomatis bila
-- ada (Dependabot fix PR), atau NULL bila perbaikan masih manual.

CREATE TABLE IF NOT EXISTS code_scanning_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  number integer NOT NULL,
  ref text NOT NULL,
  commit_sha text NOT NULL DEFAULT '',
  rule_id text NOT NULL,
  rule_name text NOT NULL DEFAULT '',
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','dismissed','fixed')),
  file_path text NOT NULL,
  line_start integer NOT NULL DEFAULT 1,
  line_end integer NOT NULL DEFAULT 1,
  snippet text NOT NULL DEFAULT '',
  snippet_hash text NOT NULL DEFAULT '',
  message text NOT NULL DEFAULT '',
  dismissed_reason text CHECK (dismissed_reason IS NULL OR dismissed_reason IN ('false-positive','wont-fix','used-in-tests')),
  dismissed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  fixed_in_sha text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, ref, rule_id, file_path, snippet_hash)
);
CREATE INDEX IF NOT EXISTS idx_cs_alerts_repo_state ON code_scanning_alerts(repo_id, ref, state);
CREATE INDEX IF NOT EXISTS idx_cs_alerts_repo_sev ON code_scanning_alerts(repo_id, ref, severity);

CREATE TABLE IF NOT EXISTS dependabot_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  number integer NOT NULL,
  ref text NOT NULL,
  ecosystem text NOT NULL,
  package_name text NOT NULL,
  installed_version text NOT NULL DEFAULT '',
  advisory_id text NOT NULL,
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  summary text NOT NULL DEFAULT '',
  fixed_version text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','dismissed','fixed')),
  dismissed_reason text CHECK (dismissed_reason IS NULL OR dismissed_reason IN ('false-positive','wont-fix','used-in-tests')),
  dismissed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  fix_pr_number integer,
  fixed_in_sha text,
  manifest_path text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, ref, ecosystem, package_name, advisory_id)
);
CREATE INDEX IF NOT EXISTS idx_dep_alerts_repo_state ON dependabot_alerts(repo_id, ref, state);
CREATE INDEX IF NOT EXISTS idx_dep_alerts_repo_sev ON dependabot_alerts(repo_id, ref, severity);
