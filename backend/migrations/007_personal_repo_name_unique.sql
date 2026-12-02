-- 007_personal_repo_name_unique.sql — UNIQUE(owner_id, name) dari 001
-- memblokir skenario inti item 4 ronde 3: repo org menyimpan owner_id =
-- id pembuatnya, sehingga pembuat yang sudah punya repo personal `web`
-- tidak bisa membuat repo org `web` (23505 repos_owner_id_name_key)
-- walau keduanya sah hidup berdampingan (personal acme/web vs org
-- acme/web). Constraint itu diganti indeks unik PARSIAL yang hanya
-- berlaku untuk repo personal (org_id IS NULL); repo org sudah
-- dijamin unik per-org oleh idx_repos_org_name_lower (005).
-- lower(name) dipakai supaya konsisten dengan cek duplikat aplikasi
-- (org memakai lower; personal sebelumnya case-sensitive di DB tapi
-- dicek aplikasi secara case-sensitive juga — kini diseragamkan).
--
-- CATATAN LIVE: migrasi ini GAGAL (dan rollback total, satu transaksi)
-- bila sudah ada dua repo personal milik satu owner yang namanya sama
-- tanpa memperhatikan kapital (mis. `Web` vs `web`). Periksa dulu:
--   SELECT owner_id, lower(name), count(*) FROM repos
--    WHERE org_id IS NULL GROUP BY 1,2 HAVING count(*) > 1;
-- Bila ada, rapikan manual sebelum migrasi.
BEGIN;
ALTER TABLE repos DROP CONSTRAINT IF EXISTS repos_owner_id_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_repos_owner_name_lower
  ON repos (owner_id, lower(name)) WHERE org_id IS NULL;
COMMIT;
