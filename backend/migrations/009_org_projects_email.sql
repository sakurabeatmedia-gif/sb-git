-- 009_org_projects_email.sql — SB Git Lanjutan ronde 6, batch P1-B
-- (Tim SB Git Lanjutan)
--
-- 1) Projects level organisasi (celah P-1 audit paritas):
--    tabel `projects` SUDAH punya kolom org_id sejak 002_collab.sql
--    (nullable, ON DELETE CASCADE) — proyek repo memakai repo_id,
--    proyek org memakai org_id + repo_id NULL. Di sini hanya ditambah
--    indeks agar daftar proyek org cepat.
-- 2) Notifikasi email (celah N-1 audit paritas):
--    - site_settings: pasangan kunci/nilai generik tingkat instance.
--      Kunci 'smtp' menyimpan konfigurasi SMTP (host/port/secure/
--      username/password/from) sebagai JSON. Password SMTP disimpan
--      apa adanya karena dibutuhkan untuk AUTH ke server SMTP —
--      siapa pun yang bisa membaca DB ini sudah memegang kredensial
--      itu; jangan pernah mengekspos nilainya lewat API (endpoint
--      hanya mengembalikan has_password).
--    - email_notification_prefs: preferensi per pengguna — peristiwa
--      apa saja yang dikirimi email (kunci yang tidak ada = default
--      aktif, lihat backend/src/mail.ts EMAIL_EVENTS).
--    - email_deliveries: jejak pengiriman yang jujur — setiap email
--      yang dicoba dikirim tercatat sent/failed/skipped beserta
--      alasannya, supaya UI tidak pernah mengklaim terkirim bila
--      tidak ada SMTP atau bila pengguna mematikannya.
--
-- Idempotent: semua objek memakai IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS site_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_notification_prefs (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email_enabled boolean NOT NULL DEFAULT true,
  events jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  notification_id uuid REFERENCES notifications(id) ON DELETE SET NULL,
  to_email text NOT NULL,
  subject text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'failed'
    CHECK (status IN ('sent', 'failed', 'skipped_no_smtp', 'skipped_disabled')),
  error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_user ON email_deliveries(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id);
