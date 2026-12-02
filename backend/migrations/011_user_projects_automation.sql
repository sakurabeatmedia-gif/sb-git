-- 011_user_projects_automation.sql — SB Git Parity, Tim Projects (J-3/J-4)
--
-- J-3 Projects level user: TIDAK butuh kolom baru — tabel `projects`
-- sudah punya `owner_id` sejak 002_collab.sql. Proyek user adalah baris
-- dengan repo_id NULL, org_id NULL, owner_id = pemiliknya. Di sini hanya
-- ditambah indeks agar daftar proyek user cepat.
--
-- J-4 Projects automation: tabel `project_rules` — aturan otomatis per
-- proyek, ala GitHub Projects (beta) yang disederhanakan:
--   label_to_status      — item issue berlabel X dipindah ke status Y
--   issue_closed_to_done — item issue yang sudah closed dipindah ke Done
--   pr_merged_to_done    — item PR yang sudah merged dipindah ke Done
--   auto_add             — issue/PR baru di repo X otomatis masuk proyek
-- `config` (jsonb) per tipe:
--   label_to_status:      { label: string, status: string }
--   issue_closed_to_done: { status?: string }            (default "Done")
--   pr_merged_to_done:    { status?: string }            (default "Done")
--   auto_add:             { repo: "owner/name", labels?: string[],
--                           include_prs?: boolean, status?: string }
--
-- Idempotent: semua objek memakai IF NOT EXISTS.
-- Batasan jujur (lihat docs/projects-user-and-automation.md): TIDAK ada
-- event bus di backend — aturan dijalankan saat board proyek dimuat,
-- saat item ditambahkan, dan lewat tombol "Run rules now". Bukan
-- event-driven penuh.

CREATE INDEX IF NOT EXISTS idx_projects_owner_user ON projects(owner_id)
  WHERE repo_id IS NULL AND org_id IS NULL;

CREATE TABLE IF NOT EXISTS project_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('label_to_status', 'issue_closed_to_done', 'pr_merged_to_done', 'auto_add')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_rules_project ON project_rules(project_id);
