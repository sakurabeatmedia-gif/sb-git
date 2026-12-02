/**
 * SB Git pre-receive hook runner.
 *
 * Invoked by git (via the `pre-receive` shell shim installed in each
 * bare repo) with update lines on stdin: "<old> <new> <ref>".
 *
 * It enforces two things, both read from the live state:
 *  1. Branch protection from the `branch_protections` table (when the
 *     table exists — the query is defensive, a missing table means
 *     "no protection configured" rather than a failed push).
 *  2. Local-pattern secret scanning over the incoming commits: generic
 *     well-known shapes (AWS keys, private-key headers, common token
 *     prefixes). This is local-pattern scanning, NOT GitHub's partner
 *     catalogue. A match blocks the push with a clear message.
 */
import * as fs from "fs";
import * as path from "path";
import { pool } from "./db";
import { SECRET_PATTERNS } from "./git";
import { runOk } from "./util";

const ZERO = "0000000000000000000000000000000000000000";

async function main(): Promise<number> {
  const input = fs.readFileSync(0, "utf8");
  const lines = input.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return 0;

  // GIT_DIR is "." when receive-pack runs this hook: http-backend sets a
  // relative GIT_DIR and chdirs into the bare repo, so the raw value must
  // be resolved against the working directory. Without this, repoBase
  // became "." (owner/repo unresolvable), repoId stayed null, and the
  // branch-protection checks below were silently skipped for EVERY push
  // over HTTP — not just org repos. The secret scan below does not
  // depend on repoId, so it was unaffected.
  const gitDirRaw = process.env.GIT_DIR || process.cwd();
  const gitDir = path.isAbsolute(gitDirRaw)
    ? gitDirRaw
    : path.resolve(process.cwd(), gitDirRaw);
  // Derive owner/repo from "<repos>/<owner>/<repo>.git" (personal) or
  // "<repos>/orgs/<org>/<repo>.git" (org, skema item 4 ronde 3): dua
  // segmen terakhir selalu <owner>/<repo>, jadi derivasi ini benar
  // untuk kedua layout.
  const repoBase = gitDir.replace(/\.git$/, "");
  const repoName = repoBase.split("/").pop() || "";
  const ownerName = repoBase.split("/").slice(-2, -1)[0] || "";

  // Resolve repo id (may fail if the DB row is gone — then skip DB checks).
  // Same resolution as getRepo() in util.ts: user-owned repos first
  // (org_id IS NULL, so an org repo is never mis-resolved through its
  // creator's username), then org-owned repos by slug. Without the org
  // fallback, repoId stayed null for every org repo and the branch
  // protection checks below were silently skipped for them.
  let repoId: string | null = null;
  try {
    const r = await pool.query<{ id: string }>(
      `SELECT r.id FROM repos r JOIN users u ON u.id = r.owner_id
       WHERE LOWER(u.username) = LOWER($1) AND r.name = $2 AND r.org_id IS NULL`,
      [ownerName, repoName],
    );
    repoId = r.rows[0]?.id || null;
    if (!repoId) {
      const o = await pool.query<{ id: string }>(
        `SELECT r.id FROM repos r JOIN orgs o ON o.id = r.org_id
         WHERE LOWER(o.slug) = LOWER($1) AND r.name = $2`,
        [ownerName, repoName],
      );
      repoId = o.rows[0]?.id || null;
    }
  } catch {
    repoId = null;
  }

  // --- R-8 (parity/repo): repo yang diarsipkan read-only — tolak SEMUA
  // push (termasuk hapus branch/tag) sebelum pemeriksaan lain. Pesan
  // sama persis dengan rejectIfArchived di routes/repos.ts.
  if (repoId) {
    try {
      const ar = await pool.query<{ archived: boolean }>(
        "SELECT archived FROM repos WHERE id=$1",
        [repoId],
      );
      if (ar.rows[0]?.archived === true) {
        process.stderr.write(
          "remote: error: This repository has been archived. You can still view it, but you cannot push or make changes. Unarchive it in Settings to resume work.\n",
        );
        process.stderr.write(
          "remote: error: SB Git blocked this push. Fix the problem above and push again.\n",
        );
        return 1;
      }
    } catch {
      // Query gagal (mis. kolom belum ada sebelum migrasi 011 —
      // archived sendiri ada sejak 001, jadi ini hampir mustahil):
      // jangan blokir push karena kegagalan baca.
    }
  }

  const errors: string[] = [];

  for (const line of lines) {
    const [oldSha, newSha, ref] = line.split(/\s+/);
    if (!oldSha || !newSha || !ref) continue;
    const isBranch = ref.startsWith("refs/heads/");
    const branch = isBranch ? ref.slice("refs/heads/".length) : null;
    const isDelete = newSha === ZERO;

    // --- Branch protection (defensive: missing table => no protection) ---
    if (isBranch && branch && repoId) {
      try {
        const pr = await pool.query<{
          block_force_push: boolean;
          block_deletion: boolean;
        }>(
          "SELECT block_force_push, block_deletion FROM branch_protections WHERE repo_id=$1 AND branch=$2",
          [repoId, branch],
        );
        const prot = pr.rows[0];
        if (prot) {
          if (isDelete && prot.block_deletion) {
            errors.push(`Branch protection: deletion of protected branch '${branch}' is blocked.`);
            continue;
          }
          if (!isDelete && oldSha !== ZERO && prot.block_force_push) {
            const anc = await runOk("git", ["--git-dir", gitDir, "merge-base", "--is-ancestor", oldSha, newSha]);
            if (anc.code !== 0) {
              errors.push(`Branch protection: force-push to protected branch '${branch}' is blocked.`);
              continue;
            }
          }
        }
      } catch {
        // Table missing or query failed: do not block the push.
      }
    }

    if (isDelete) continue;

    // --- Secret scan over the incoming commits ---
    const range =
      oldSha === ZERO
        ? `${newSha} --not --all`
        : `${oldSha}..${newSha}`;
    const listR = await runOk("git", ["--git-dir", gitDir, "rev-list", ...range.split(" ")]);
    if (listR.code !== 0) continue;
    const commits = listR.stdout.split("\n").filter(Boolean).slice(0, 200);
    if (!commits.length) continue;
    const logR = await runOk("git", [
      "--git-dir", gitDir, "log", "-p", "--format=%B%x00", "--no-color", ...commits,
    ]);
    const text = logR.stdout;
    const hits: string[] = [];
    for (const p of SECRET_PATTERNS) {
      if (new RegExp(p.source).test(text)) hits.push(p.name);
    }
    if (hits.length) {
      errors.push(
        `Secret scanning blocked this push: possible secret detected (${[...new Set(hits)].join(", ")}). ` +
          `Remove the secret from the commit(s) and push again. ` +
          `This is local-pattern scanning for common secret shapes.`,
      );
    }
  }

  if (errors.length) {
    for (const e of errors) {
      process.stderr.write(`remote: error: ${e}\n`);
    }
    process.stderr.write(
      "remote: error: SB Git blocked this push. Fix the problem above and push again.\n",
    );
    return 1;
  }
  return 0;
}

main()
  .then(async (code) => {
    await pool.end().catch(() => undefined);
    process.exit(code);
  })
  .catch(async (err) => {
    process.stderr.write(`remote: error: pre-receive hook failed: ${(err as Error).message}\n`);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
