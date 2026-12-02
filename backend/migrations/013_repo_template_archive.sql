-- 011_repo_template_archive.sql (Tim SB Git Parity, R-7/R-8)
--
-- R-7 repo template: kolom is_template menandai repo sebagai template
-- yang bisa dipakai untuk membuat repo baru (POST .../generate).
-- R-8 arsip repo: kolom archived SUDAH ada sejak 001_init.sql, jadi
-- migrasi ini tidak menambah apa-apa untuk arsip — hanya template.
-- Idempotent (IF NOT EXISTS), seperti semua migrasi lain.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS is_template BOOLEAN NOT NULL DEFAULT FALSE;
