-- 005_org_repo_name_unique.sql — close the race window behind transfer
-- name-clash checks (L2). repos has UNIQUE(owner_id, name) only, so two
-- concurrent transfers into the same org could create two same-named org
-- repos; the pre-check in the transfer handler cannot see the other
-- in-flight UPDATE. A partial unique index enforces it at the DB level;
-- a genuine clash then surfaces as 23505, which the handler re-verifies
-- before reporting it as a name clash. Idempotent. Verified: no duplicate
-- (org_id, lower(name)) pairs existed when this was added (2026-12-02).

CREATE UNIQUE INDEX IF NOT EXISTS idx_repos_org_name_lower
  ON repos (org_id, lower(name)) WHERE org_id IS NOT NULL;
