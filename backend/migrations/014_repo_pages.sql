-- 014_repo_pages.sql — Pengaturan Pages per repo (Fase 0 domain, GAP-1).
-- Dashboard RepoSettings.tsx (PagesSection) GET + POST
-- /api/v1/repos/:owner/:repo/settings/pages dengan { enabled, source }.
-- Tanpa baris di sini, Pages berperilaku seperti sebelum ada pengaturan:
-- aktif, sumber gh-pages dulu lalu fallback /docs (lihat
-- backend/src/pages-settings.ts). Jadi migrasi ini tidak mengubah repo
-- yang sudah live (mis. nara-novel) sampai admin mengubah pengaturannya.
CREATE TABLE IF NOT EXISTS repo_pages (
  repo_id uuid PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  source text NOT NULL DEFAULT 'gh-pages' CHECK (source IN ('gh-pages', 'docs')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
