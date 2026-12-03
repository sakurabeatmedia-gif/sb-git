/**
 * SB Git — pengaturan Pages per repo (tabel repo_pages, migrasi 014).
 *
 * Dipakai tiga tempat:
 * - GET/POST /api/v1/repos/:owner/:repo/settings/pages (routes/settings.ts)
 *   — panel Pages di dashboard.
 * - servePagesRepo (routes/repos.ts) — menghormati enabled=false dan
 *   source yang dipilih admin.
 * - POST .../settings/domains (routes/domains.ts) — menolak pendaftaran
 *   domain ke repo yang Pages-nya dimatikan.
 *
 * Tanpa baris repo_pages, repo berperilaku seperti sebelum pengaturan
 * ini ada: Pages AKTIF, sumber gh-pages dulu lalu fallback /docs
 * (configured=false). Jadi repo yang sudah live tidak berubah sampai
 * admin menyimpan pengaturannya.
 */
import { pool } from "./db";

export type PagesSource = "gh-pages" | "docs";

export interface PagesSettings {
  enabled: boolean;
  source: PagesSource;
  /** true bila admin pernah menyimpan pengaturan repo ini. */
  configured: boolean;
}

/** Buat tabel bila migrasi 014 belum dijalankan (idempotent). */
export async function ensureRepoPagesTable(): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS repo_pages (
       repo_id uuid PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
       enabled boolean NOT NULL DEFAULT true,
       source text NOT NULL DEFAULT 'gh-pages' CHECK (source IN ('gh-pages', 'docs')),
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

export async function getPagesSettings(repoId: string): Promise<PagesSettings> {
  let rows: Array<{ enabled: boolean; source: string }> = [];
  try {
    const r = await pool.query<{ enabled: boolean; source: string }>(
      "SELECT enabled, source FROM repo_pages WHERE repo_id=$1",
      [repoId],
    );
    rows = r.rows;
  } catch (e) {
    // Tabel belum ada (migrasi 014 belum jalan): perlakukan sebagai
    // belum dikonfigurasi, jangan gagalkan penyajian Pages.
    if ((e as { code?: string }).code === "42P01") {
      return { enabled: true, source: "gh-pages", configured: false };
    }
    throw e;
  }
  if (!rows.length) return { enabled: true, source: "gh-pages", configured: false };
  return {
    enabled: rows[0].enabled,
    source: rows[0].source === "docs" ? "docs" : "gh-pages",
    configured: true,
  };
}

export async function setPagesSettings(
  repoId: string,
  enabled: boolean,
  source: PagesSource,
): Promise<PagesSettings> {
  await ensureRepoPagesTable();
  const { rows } = await pool.query<{ enabled: boolean; source: string }>(
    `INSERT INTO repo_pages (repo_id, enabled, source) VALUES ($1,$2,$3)
     ON CONFLICT (repo_id) DO UPDATE SET enabled=EXCLUDED.enabled, source=EXCLUDED.source, updated_at=now()
     RETURNING enabled, source`,
    [repoId, enabled, source],
  );
  return {
    enabled: rows[0].enabled,
    source: rows[0].source === "docs" ? "docs" : "gh-pages",
    configured: true,
  };
}
