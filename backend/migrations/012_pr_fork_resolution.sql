-- SB Git — parity P-9 (PR lintas fork) + B-4 (branch protection:
-- require_conversation_resolution + restrict_pushers).
--
-- P-9: PR bisa dibuat dengan head dari repo fork. prs.head_repo_id
-- menunjuk repo fork (NULL = head branch di repo yang sama, perilaku
-- lama), head_repo_full_name menyimpan "owner/repo" saat PR dibuat
-- supaya tampilan "user:branch" tetap benar walau fork dihapus/di-rename.
--
-- B-4: percakapan PR bisa di-resolve. pr_comments.resolved menandai
-- thread komentar sudah diselesaikan; mergeBlockers() menolak merge
-- bila require_conversation_resolution aktif dan masih ada komentar
-- yang belum resolved. restrict_pushers sendiri tidak butuh kolom baru
-- (sudah ada di branch_protections sejak 002_collab.sql) — yang baru
-- adalah penegakannya di git-hook.ts.

ALTER TABLE prs
  ADD COLUMN IF NOT EXISTS head_repo_id uuid REFERENCES repos(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS head_repo_full_name text;

ALTER TABLE pr_comments
  ADD COLUMN IF NOT EXISTS resolved boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_pr_comments_pr_resolved ON pr_comments(pr_id, resolved);
CREATE INDEX IF NOT EXISTS idx_prs_head_repo ON prs(head_repo_id);
