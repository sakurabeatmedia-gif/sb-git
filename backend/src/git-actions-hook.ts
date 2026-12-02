/**
 * SB Git post-receive hook runner (Tim SB Git Lanjutan, ronde 6).
 *
 * Invoked by git (via the `post-receive` shell shim in the shared hooks
 * dir, see src/git.ts) with update lines on stdin: "<old> <new> <ref>".
 *
 * It fires Actions triggers for the push (see src/actions-trigger.ts):
 * `push` workflows whose `on:` matches, plus `pull_request`
 * (synchronize) workflows for open PRs whose head branch was pushed.
 *
 * This hook NEVER fails a push: any error is written as a remote
 * warning and the hook exits 0. A trigger that cannot run (DB down,
 * repo row gone) is skipped, not retried — the run can still be
 * started by manual dispatch from the Actions page.
 */
import * as fs from "fs";
import * as path from "path";
import { pool } from "./db";
import { pool as collabPool } from "./collab-shared";
import { resolveTriggerRepo, triggerPushRuns } from "./actions-trigger";
import { runSecurityScansForPush } from "./security-scan";

const ZERO = "0000000000000000000000000000000000000000";

async function main(): Promise<number> {
  const input = fs.readFileSync(0, "utf8");
  const lines = input.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return 0;

  const gitDirRaw = process.env.GIT_DIR || process.cwd();
  const gitDir = path.isAbsolute(gitDirRaw)
    ? gitDirRaw
    : path.resolve(process.cwd(), gitDirRaw);
  const repoBase = gitDir.replace(/\.git$/, "");
  const repoName = repoBase.split("/").pop() || "";
  const ownerName = repoBase.split("/").slice(-2, -1)[0] || "";

  let repo = null;
  try {
    repo = await resolveTriggerRepo(ownerName, repoName);
  } catch {
    repo = null;
  }
  if (!repo) return 0;

  for (const line of lines) {
    const [oldSha, newSha, ref] = line.split(/\s+/);
    if (!oldSha || !newSha || !ref) continue;
    if (newSha === ZERO) continue; // deletions never trigger
    if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/tags/")) continue;
    try {
      await triggerPushRuns({ repo, ref, oldSha, newSha, actorId: null });
    } catch (err) {
      process.stderr.write(
        `remote: warning: SB Git Actions trigger failed for ${ref}: ${(err as Error).message}\n`,
      );
    }
    // Ronde 6, P2-B — code scanning + Dependabot on push to the default
    // branch. Best-effort, never fails the push: a scan failure is a
    // remote warning, and alerts can always be regenerated on demand
    // from the Security page.
    if (ref.startsWith("refs/heads/")) {
      try {
        await runSecurityScansForPush(repo, ref, newSha);
      } catch (err) {
        process.stderr.write(
          `remote: warning: SB Git security scan failed for ${ref}: ${(err as Error).message}\n`,
        );
      }
    }
  }
  return 0;
}

main()
  .then(async (code) => {
    await pool.end().catch(() => undefined);
    await collabPool.end().catch(() => undefined);
    process.exit(code);
  })
  .catch(async (err) => {
    process.stderr.write(`remote: warning: post-receive hook failed: ${(err as Error).message}\n`);
    await pool.end().catch(() => undefined);
    await collabPool.end().catch(() => undefined);
    process.exit(0);
  });
