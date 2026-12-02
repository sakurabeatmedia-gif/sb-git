-- 008_round4.sql — Tim SB Git Lanjutan, ronde 4 (2026-12-02).
-- Idempotent (IF NOT EXISTS / OR REPLACE / DROP TRIGGER IF EXISTS).
--
--   SEDANG-1  org_members.public — keanggotaan publik org, default
--             privat seperti GitHub (profil org anon hanya menampilkan
--             anggota yang memilih publik).
--   RENDAH-3  users.use_noreply_email — opt-in alamat noreply untuk
--             commit via web/API (lihat util.ts noreplyEmail).
--   TINGGI-4  repo_transfers — transfer repo dua langkah: permintaan
--             pending sampai penerima / owner org menyetujui.
--   TINGGI-3  trigger check_namespace_collision — backstop DB untuk
--             cek aplikasi: slug org tidak boleh sama dengan username
--             dan sebaliknya (namespace tunggal user-vs-org).
--   KRITIS-2  trigger check_team_member_is_org_member — backstop DB:
--             team_members hanya untuk anggota org; plus pembersihan
--             baris team_members yatim yang tertinggal akibat bug itu
--             (anggota yang sudah dikeluarkan dari org).
--   TINGGI-2  akun seed sbmedia bukan lagi site admin (akun + repo
--             seed tetap ada, hanya is_admin dimatikan).
BEGIN;

ALTER TABLE org_members ADD COLUMN IF NOT EXISTS public boolean NOT NULL DEFAULT false;

ALTER TABLE users ADD COLUMN IF NOT EXISTS use_noreply_email boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS repo_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_type text NOT NULL CHECK (to_type IN ('user','org')),
  to_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  to_org_id uuid REFERENCES orgs(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','cancelled','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  CHECK (
    (to_type = 'user' AND to_user_id IS NOT NULL AND to_org_id IS NULL) OR
    (to_type = 'org' AND to_org_id IS NOT NULL AND to_user_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_repo_transfers_repo ON repo_transfers (repo_id, status);
-- Satu transfer pending per repo: permintaan kedua ditolak sampai yang
-- pertama diputuskan / kedaluwarsa.
CREATE UNIQUE INDEX IF NOT EXISTS idx_repo_transfers_one_pending
  ON repo_transfers (repo_id) WHERE status = 'pending';

-- Namespace tunggal user-vs-org (TINGGI-3). Cek aplikasi di
-- POST /orgs dan POST /auth/signup adalah garis depan; trigger ini
-- menutup celah bila ada jalur tulis lain (seed, SQL langsung).
CREATE OR REPLACE FUNCTION check_namespace_collision() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'orgs' THEN
    IF EXISTS (SELECT 1 FROM users WHERE lower(username) = lower(NEW.slug)) THEN
      RAISE EXCEPTION 'organisation slug is already taken as a username: %', NEW.slug;
    END IF;
  ELSIF TG_TABLE_NAME = 'users' THEN
    IF EXISTS (SELECT 1 FROM orgs WHERE lower(slug) = lower(NEW.username)) THEN
      RAISE EXCEPTION 'username is already taken as an organisation slug: %', NEW.username;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_orgs_namespace ON orgs;
CREATE TRIGGER trg_orgs_namespace BEFORE INSERT ON orgs FOR EACH ROW EXECUTE FUNCTION check_namespace_collision();
DROP TRIGGER IF EXISTS trg_users_namespace ON users;
CREATE TRIGGER trg_users_namespace BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION check_namespace_collision();

-- team_members hanya untuk anggota org (KRITIS-2, defense in depth —
-- roleFor()/orgRoleFor() juga sudah dijaga di kode).
CREATE OR REPLACE FUNCTION check_team_member_is_org_member() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM teams t JOIN org_members om ON om.org_id = t.org_id
    WHERE t.id = NEW.team_id AND om.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'user is not a member of the team''s organisation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_team_members_org_member ON team_members;
CREATE TRIGGER trg_team_members_org_member BEFORE INSERT OR UPDATE ON team_members
  FOR EACH ROW EXECUTE FUNCTION check_team_member_is_org_member();
-- Bersihkan baris team_members yatim peninggalan bug KRITIS-2.
DELETE FROM team_members tm WHERE NOT EXISTS (
  SELECT 1 FROM teams t JOIN org_members om ON om.org_id = t.org_id
  WHERE t.id = tm.team_id AND om.user_id = tm.user_id
);

-- Akun seed sbmedia bukan lagi site admin (TINGGI-2). Akun dan repo
-- seed-nya tetap ada; hanya hak istimewa situs yang dicabut, karena
-- GitHub.com tidak punya site admin yang berkuasa atas repo pengguna.
UPDATE users SET is_admin = false WHERE username = 'sbmedia';

COMMIT;
