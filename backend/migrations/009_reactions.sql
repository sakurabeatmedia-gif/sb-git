-- 009_reactions.sql — Reactions emoji ala GitHub (Tim SB Git Lanjutan, ronde 6, P1-A / I-1)
--
-- Satu baris = satu pengguna memberi satu emoji pada satu subjek.
-- Subjek bisa berupa issue, komentar issue, PR, komentar PR, diskusi,
-- atau komentar diskusi — semuanya di repo yang sama (repo_id di sini
-- dipakai untuk memvalidasi kepemilikan subjek + mempercepat hapus
-- berantai saat repo dihapus).
-- Emoji yang diizinkan sama dengan GitHub: +1, -1, laugh, hooray,
-- confused, heart, rocket, eyes. UNIQUE mencegah pengguna yang sama
-- memberi emoji yang sama dua kali pada subjek yang sama (klik kedua
-- = toggle off, seperti GitHub).
CREATE TABLE IF NOT EXISTS reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('issue', 'issue_comment', 'pr', 'pr_comment', 'discussion', 'discussion_comment')),
  subject_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (content IN ('+1', '-1', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id, user_id, content)
);
CREATE INDEX IF NOT EXISTS idx_reactions_subject ON reactions (subject_type, subject_id);
CREATE INDEX IF NOT EXISTS idx_reactions_repo ON reactions (repo_id);
