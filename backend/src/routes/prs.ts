/**
 * SB Git — Pull requests (collab agent). Real git merges only.
 * merge/squash/rebase are performed in a temp clone and pushed to the
 * bare repo; rebase replays commits, squash creates one commit.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, forbidden, notFound, requireAuth, requireRepoRead,
  requireRepoRole, nextNumber, notify, notifyMentions, notifyRepoWatchers, subscribe,
  logActivity, dispatchWebhooks, git, gitOk, refSha, refExists, repoBarePath, requireRepoInteract,
  showFile, listTreeFiles, roleFor, ApiError, authorEmailForUser, type RepoRow,
} from "../collab-shared";
import { closeIssuesFromMessage } from "./issues";
import { triggerPullRequestRuns, triggerPushRuns, type TriggerRepo } from "../actions-trigger";

function triggerRepoOf(repo: RepoRow): TriggerRepo {
  return { id: repo.id, owner: repo.owner_name, name: repo.name, isOrg: !!repo.org_id, defaultBranch: repo.default_branch };
}

async function withTempClone<T>(barePath: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-pr-"));
  try {
    await git(["clone", "--quiet", barePath, dir]);
    // clone of a bare repo leaves origin; work in the clone directly.
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function gitIn(dir: string, args: string[], input?: string) {
  return git(args, dir, input ? { input } : {});
}

interface PrRow extends Record<string, unknown> {
  id: string; number: number; title: string; body: string; state: string;
  draft: boolean; base_branch: string; head_branch: string; head_sha: string | null;
  base_sha: string | null; mergeable: boolean | null; author_id: string;
  created_at: string; updated_at: string; merged_at: string | null;
}

async function prJson(repo: RepoRow, row: PrRow): Promise<Record<string, unknown>> {
  const author = await pool.query("SELECT username FROM users WHERE id=$1", [row.author_id]);
  const reviews = await pool.query(
    `SELECT r.*, u.username AS reviewer FROM pr_reviews r JOIN users u ON u.id=r.reviewer_id
      WHERE r.pr_id=$1 ORDER BY r.created_at`, [row.id],
  );
  return {
    id: row.id, number: row.number, title: row.title, body: row.body,
    state: row.state, draft: row.draft, base_branch: row.base_branch,
    head_branch: row.head_branch, head_sha: row.head_sha, base_sha: row.base_sha,
    mergeable: row.mergeable, author: author.rows[0]?.username || null,
    reviews: reviews.rows, merged_at: row.merged_at,
    created_at: row.created_at, updated_at: row.updated_at,
    url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${row.number}`,
  };
}

/** 3-dot diff: merge-base(base, head) ... head. */
async function diff3dot(bare: string, base: string, head: string) {
  const mb = await git(["merge-base", base, head], bare);
  const baseSha = mb.stdout.trim();
  const headSha = (await refSha(bare, head)) || head;
  const num = await git(["diff", "--numstat", `${baseSha}...${head}`], bare).catch(() => ({ stdout: "", stderr: "" }));
  const files: { path: string; additions: number; deletions: number; status: string }[] = [];
  const statusOut = await git(["diff", "--name-status", `${baseSha}...${head}`], bare).catch(() => ({ stdout: "", stderr: "" }));
  const numMap = new Map<string, { a: number; d: number }>();
  for (const line of num.stdout.split("\n")) {
    const [a, d, f] = line.split("\t");
    if (f) numMap.set(f, { a: a === "-" ? 0 : Number(a), d: d === "-" ? 0 : Number(d) });
  }
  for (const line of statusOut.stdout.split("\n")) {
    const [st, f] = line.split("\t");
    if (!f) continue;
    const n = numMap.get(f) || { a: 0, d: 0 };
    files.push({ path: f, additions: n.a, deletions: n.d, status: st });
  }
  const commitsOut = await git(["log", "--format=%H%x00%an%x00%ae%x00%at%x00%s", `${baseSha}..${head}`], bare).catch(() => ({ stdout: "", stderr: "" }));
  const commits = commitsOut.stdout.split("\n").filter(Boolean).map((line) => {
    const [sha, author, email, at, subject] = line.split("\x00");
    return { sha, author, email, date: new Date(Number(at) * 1000).toISOString(), subject };
  });
  const diffText = await git(["diff", `${baseSha}...${head}`], bare).catch(() => ({ stdout: "", stderr: "" }));
  return { merge_base: baseSha, head_sha: headSha, files, commits, diff: diffText.stdout };
}

async function computeMergeable(bare: string, base: string, head: string): Promise<boolean | null> {
  try {
    return await withTempClone(bare, async (dir) => {
      await gitIn(dir, ["fetch", "--quiet", "origin"]);
      const { stdout } = await gitIn(dir, ["merge-tree", "--write-tree", `origin/${base}`, `origin/${head}`]);
      const first = stdout.trim().split("\n")[0] || "";
      // merge-tree prints the tree OID, then "conflicted file info" if conflicts.
      return !stdout.includes("conflicted file info") && /^[0-9a-f]{40}$/.test(first);
    });
  } catch {
    return null;
  }
}

/** Parse .github/CODEOWNERS from the head ref; return {owner -> paths}. */
export async function parseCodeowners(bare: string, ref: string): Promise<{ pattern: string; owners: string[] }[]> {
  const raw = await showFile(bare, ref, ".github/CODEOWNERS");
  if (!raw) return [];
  const out: { pattern: string; owners: string[] }[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    out.push({ pattern: parts[0], owners: parts.slice(1).map((o) => o.replace(/^@/, "")) });
  }
  return out;
}

function codeownerMatch(pattern: string, filePath: string): boolean {
  // Simplified gitignore-style match: `*` within a segment, `**` any depth.
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  re += "$";
  const p = pattern.startsWith("/") ? pattern.slice(1) : pattern;
  const rx = new RegExp("^" + re.slice(1).replace(/^\^/, "") );
  void rx;
  const full = new RegExp(re);
  if (full.test(filePath)) return true;
  // `docs/` style directory prefix and bare `*.js` (any depth) patterns.
  if (pattern.endsWith("/")) return filePath.startsWith(pattern);
  if (!pattern.includes("/")) return filePath.split("/").pop() === pattern || new RegExp(re).test(filePath.split("/").pop() || "");
  return full.test("/" + filePath) || full.test(filePath);
}

export async function codeownersForFiles(
  bare: string, ref: string, files: string[],
): Promise<string[]> {
  const rules = await parseCodeowners(bare, ref);
  const owners = new Set<string>();
  for (const f of files) {
    for (const r of rules) if (codeownerMatch(r.pattern, f)) r.owners.forEach((o) => owners.add(o));
  }
  return [...owners];
}

/** Check branch protection merge gates. Returns blocking reasons (empty = clear). */
export async function mergeBlockers(
  repo: RepoRow, pr: PrRow, headSha: string | null,
): Promise<string[]> {
  const blockers: string[] = [];
  const { rows } = await pool.query(
    "SELECT * FROM branch_protections WHERE repo_id=$1 AND branch=$2",
    [repo.id, pr.base_branch],
  );
  if (!rows.length) return blockers;
  const prot = rows[0];
  if (prot.require_reviews) {
    const { rows: revs } = await pool.query(
      `SELECT state FROM pr_reviews WHERE pr_id=$1 ORDER BY created_at DESC`, [pr.id],
    );
    const latestByReviewer = new Map<string, string>();
    // reviewer ids are not in this select; re-query with reviewer
    const { rows: rev2 } = await pool.query(
      `SELECT reviewer_id, state FROM pr_reviews WHERE pr_id=$1 ORDER BY created_at DESC`, [pr.id],
    );
    for (const r of rev2) if (!latestByReviewer.has(r.reviewer_id)) latestByReviewer.set(r.reviewer_id, r.state);
    void revs;
    const approvals = [...latestByReviewer.values()].filter((s) => s === "approve").length;
    const changesRequested = [...latestByReviewer.values()].some((s) => s === "request_changes");
    if (changesRequested) blockers.push("changes requested by a reviewer");
    if (approvals < Number(prot.required_approvals || 1)) {
      blockers.push(`requires ${prot.required_approvals || 1} approving review(s), has ${approvals}`);
    }
  }
  if (prot.require_status_checks && headSha) {
    const { rows: runs } = await pool.query(
      `SELECT conclusion, status FROM action_runs WHERE repo_id=$1 AND head_sha=$2 ORDER BY created_at DESC`,
      [repo.id, headSha],
    );
    if (!runs.length) blockers.push("no status checks have run for the head commit");
    else {
      const latest = runs[0];
      if (latest.status !== "completed") blockers.push("status checks still running for the head commit");
      else if (latest.conclusion !== "success") blockers.push(`status checks failed for the head commit (${latest.conclusion})`);
    }
  }
  return blockers;
}

export function registerPrRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/pulls", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { state?: string; author?: string; sort?: string };
    const state = q.state || "open";
    const where = ["repo_id = $1"];
    const args: unknown[] = [repo.id];
    if (state !== "all") { where.push("state = $2"); args.push(state); }
    if (q.author) { where.push(`author_id = (SELECT id FROM users WHERE lower(username)=lower($${args.length + 1}))`); args.push(q.author); }
    const { rows } = await pool.query(
      `SELECT * FROM prs WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT 100`, args,
    );
    return { pulls: await Promise.all(rows.map((r) => prJson(repo, r as PrRow))) };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { base?: string; head?: string; title?: string; body?: string; draft?: boolean };
    if (!b.base || !b.head || !b.title) throw badRequest("base, head and title are required");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    if (!(await refExists(bare, `refs/heads/${b.base}`))) throw badRequest(`base branch not found: ${b.base}`);
    if (!(await refExists(bare, `refs/heads/${b.head}`))) throw badRequest(`head branch not found: ${b.head}`);
    if (b.base === b.head) throw badRequest("base and head must differ");
    const headSha = await refSha(bare, `refs/heads/${b.head}`);
    const baseSha = await refSha(bare, `refs/heads/${b.base}`);
    const n = await nextNumber("prs", repo.id);
    const { rows } = await pool.query(
      `INSERT INTO prs (repo_id, number, title, body, draft, base_branch, head_branch, head_sha, base_sha, author_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [repo.id, n, b.title, b.body || "", !!b.draft, b.base, b.head, headSha, baseSha, user.id],
    );
    const pr = rows[0] as PrRow;
    // CODEOWNERS: auto-request review from owners of changed paths.
    try {
      const d = await diff3dot(bare, `refs/heads/${b.base}`, `refs/heads/${b.head}`);
      const owners = await codeownersForFiles(bare, `refs/heads/${b.head}`, d.files.map((f) => f.path));
      for (const name of owners) {
        const u = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [name]);
        if (u.rows.length && u.rows[0].id !== user.id) {
          await notify({ userId: u.rows[0].id, repoId: repo.id, type: "pr", reason: "review_requested", title: `Review requested: ${pr.title} (#${n})`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${n}`, actorId: user.id, refType: "pr", refNumber: n });
        }
      }
    } catch { /* CODEOWNERS is best-effort; PR creation must not fail */ }
    await subscribe(user.id, repo.id, "author");
    await notifyMentions(b.body || "", repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${n}`, "pr", n, `Mentioned in PR #${n}: ${pr.title}`);
    // Ronde 6, P1-B: watcher repo diberitahu tentang PR baru (alasan
    // email "new_pr") — sebelumnya hanya CODEOWNERS + mention.
    await notifyRepoWatchers(repo, user.id, {
      type: "pr", reason: "new_pr",
      title: `New pull request #${n}: ${pr.title}`,
      url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${n}`,
      refType: "pr", refNumber: n,
    });
    await logActivity(repo.id, user.id, "pr_opened", `PR #${n}: ${pr.title}`, { number: n });
    await dispatchWebhooks(repo.id, "pull_request", { action: "opened", pull_request: await prJson(repo, pr), repository: `${repo.owner_name}/${repo.name}` });
    // Actions: PR dibuka = event pull_request (opened). Best-effort —
    // kegagalan trigger tidak boleh menggagalkan pembuatan PR.
    await triggerPullRequestRuns({ repo: triggerRepoOf(repo), number: n, baseBranch: b.base, headBranch: b.head, headSha: headSha || "", action: "opened", actorId: user.id }).catch(() => undefined);
    return { pull: await prJson(repo, pr) };
  });

  app.get("/api/v1/repos/:owner/:repo/pulls/:n", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const d = await diff3dot(bare, `refs/heads/${pr.base_branch}`, `refs/heads/${pr.head_branch}`);
    const mergeable = await computeMergeable(bare, pr.base_branch, pr.head_branch);
    if (mergeable !== pr.mergeable) {
      await pool.query("UPDATE prs SET mergeable=$1 WHERE id=$2", [mergeable, pr.id]);
      pr.mergeable = mergeable;
    }
    const blockers = await mergeBlockers(repo, pr, d.head_sha);
    const comments = await pool.query(
      `SELECT c.*, u.username AS author FROM pr_comments c JOIN users u ON u.id=c.author_id
        WHERE c.pr_id=$1 ORDER BY c.created_at`, [pr.id],
    );
    return { pull: await prJson(repo, pr), diff: d, merge_blockers: blockers, comments: comments.rows };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/reviews", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { state?: string; body?: string };
    if (!b.state || !["approve", "request_changes", "comment"].includes(b.state)) throw badRequest("state must be approve, request_changes or comment");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    if (pr.state !== "open") throw badRequest("pull request is not open");
    const { rows: r } = await pool.query(
      "INSERT INTO pr_reviews (pr_id, reviewer_id, state, body) VALUES ($1,$2,$3,$4) RETURNING *",
      [pr.id, user.id, b.state, b.body || ""],
    );
    if (pr.author_id !== user.id) {
      await notify({ userId: pr.author_id, repoId: repo.id, type: "pr", reason: "review", title: `${user.username} reviewed PR #${pr.number}: ${b.state}`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${pr.number}`, actorId: user.id, refType: "pr", refNumber: pr.number });
    }
    return { review: { ...r[0], reviewer: user.username } };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/comments", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { path?: string; line?: number; body?: string };
    if (!b.body || !b.body.trim()) throw badRequest("body is required");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    const { rows: c } = await pool.query(
      "INSERT INTO pr_comments (pr_id, author_id, path, line, body) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [pr.id, user.id, b.path || null, b.line ?? null, b.body],
    );
    await notifyMentions(b.body, repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${pr.number}`, "pr", pr.number, `Mentioned in PR #${pr.number}`);
    return { comment: { ...c[0], author: user.username } };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/merge", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { method?: string; message?: string };
    const method = b.method || "merge";
    if (!["merge", "squash", "rebase"].includes(method)) throw badRequest("method must be merge, squash or rebase");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    if (pr.state !== "open") throw badRequest(`pull request is ${pr.state}, not open`);
    if (pr.draft) throw badRequest("draft pull requests cannot be merged");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const headSha = await refSha(bare, `refs/heads/${pr.head_branch}`);
    const blockers = await mergeBlockers(repo, pr, headSha);
    if (blockers.length) throw new ApiError(409, `merge blocked: ${blockers.join("; ")}`);
    const mergeable = await computeMergeable(bare, pr.base_branch, pr.head_branch);
    if (mergeable === false) throw new ApiError(409, "merge conflicts: resolve conflicts before merging");

    const authorName = user.username;
    // RENDAH-3 (ronde 4): merge commit memakai alamat noreply bila opt-in.
    const authorEmail = await authorEmailForUser(user);
    // SHA base sebelum merge — dipakai pemicu Actions push sesudah merge.
    const baseShaBefore = await refSha(bare, `refs/heads/${pr.base_branch}`);
    let mergedSha: string;
    let mergedMessages = "";
    try {
      mergedSha = await withTempClone(bare, async (dir) => {
        await gitIn(dir, ["config", "user.name", authorName]);
        await gitIn(dir, ["config", "user.email", authorEmail]);
        await gitIn(dir, ["checkout", pr.base_branch]);
        await gitIn(dir, ["pull", "--quiet", "origin", pr.base_branch]).catch(() => undefined);
        if (method === "merge") {
          await gitIn(dir, ["merge", "--no-ff", "-m", b.message || `Merge pull request #${pr.number} from ${pr.head_branch}`, `origin/${pr.head_branch}`]);
        } else if (method === "squash") {
          await gitIn(dir, ["merge", "--squash", `origin/${pr.head_branch}`]);
          await gitIn(dir, ["commit", "-m", b.message || `${pr.title} (#${pr.number})`]);
        } else {
          // rebase: replay head commits onto base, then fast-forward base.
          await gitIn(dir, ["checkout", pr.head_branch]);
          await gitIn(dir, ["rebase", pr.base_branch]);
          await gitIn(dir, ["checkout", pr.base_branch]);
          await gitIn(dir, ["merge", "--ff-only", pr.head_branch]);
        }
        const { stdout: logOut } = await gitIn(dir, ["log", "--format=%B%x1e", `origin/${pr.base_branch}..HEAD`]);
        mergedMessages = logOut;
        await gitIn(dir, ["push", "--quiet", "origin", `${pr.base_branch}:${pr.base_branch}`]);
        const { stdout } = await gitIn(dir, ["rev-parse", "HEAD"]);
        return stdout.trim();
      });
    } catch (err) {
      throw new ApiError(409, `merge failed: ${(err as Error).message}`);
    }
    await pool.query(
      "UPDATE prs SET state='merged', merged_at=now(), merged_by=$2, head_sha=$3, updated_at=now() WHERE id=$1",
      [pr.id, user.id, mergedSha],
    );
    const closedIssues = await closeIssuesFromMessage(repo, `${pr.body}\n${mergedMessages}`, user.id);
    if (pr.author_id !== user.id) {
      await notify({ userId: pr.author_id, repoId: repo.id, type: "pr", reason: "merged", title: `PR #${pr.number} merged: ${pr.title}`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${pr.number}`, actorId: user.id, refType: "pr", refNumber: pr.number });
    }
    await logActivity(repo.id, user.id, "pr_merged", `PR #${pr.number} merged (${method})`, { number: pr.number, method, sha: mergedSha });
    await dispatchWebhooks(repo.id, "pull_request", { action: "closed", merged: true, pull_request: await prJson(repo, { ...pr, state: "merged" }), repository: `${repo.owner_name}/${repo.name}` });
    // Actions: merge mendorong base branch (push via temp clone tidak
    // melewati git hook) — picu workflow `push` eksplisit, best-effort.
    await triggerPushRuns({ repo: triggerRepoOf(repo), ref: `refs/heads/${pr.base_branch}`, oldSha: baseShaBefore || "0000000000000000000000000000000000000000", newSha: mergedSha, actorId: user.id }).catch(() => undefined);
    return { merged: true, method, sha: mergedSha, closed_issues: closedIssues };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/close", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2 AND state='open'", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("open pull request not found");
    await pool.query("UPDATE prs SET state='closed', closed_at=now(), updated_at=now() WHERE id=$1", [rows[0].id]);
    await logActivity(repo.id, user.id, "pr_closed", `PR #${rows[0].number} closed`, { number: rows[0].number });
    return { ok: true };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/reopen", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2 AND state='closed'", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("closed pull request not found");
    await pool.query("UPDATE prs SET state='open', closed_at=NULL, updated_at=now() WHERE id=$1", [rows[0].id]);
    await logActivity(repo.id, user.id, "pr_reopened", `PR #${rows[0].number} reopened`, { number: rows[0].number });
    // Actions: PR dibuka lagi = event pull_request (reopened).
    {
      const pr = rows[0] as PrRow;
      await triggerPullRequestRuns({ repo: triggerRepoOf(repo), number: pr.number, baseBranch: pr.base_branch, headBranch: pr.head_branch, headSha: pr.head_sha || "", action: "reopened", actorId: user.id }).catch(() => undefined);
    }
    return { ok: true };
  });

  // Ronde 6, P2-A (D-1): draft PR bisa diubah jadi "Ready for review"
  // ala GitHub — hanya penulis PR yang boleh (GitHub: hanya author).
  // Sesudah ini PR bisa di-merge seperti biasa (merge tetap menolak
  // draft — lihat endpoint merge di atas).
  app.post("/api/v1/repos/:owner/:repo/pulls/:n/ready", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2 AND state='open'", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("open pull request not found");
    const pr = rows[0] as PrRow;
    if (!pr.draft) throw badRequest("pull request is not a draft");
    if (pr.author_id !== user.id) throw forbidden("only the pull request author can mark it ready for review");
    await pool.query("UPDATE prs SET draft=false, updated_at=now() WHERE id=$1", [pr.id]);
    const updated = { ...pr, draft: false };
    await logActivity(repo.id, user.id, "pr_ready", `PR #${pr.number} marked ready for review`, { number: pr.number });
    await dispatchWebhooks(repo.id, "pull_request", { action: "ready_for_review", pull_request: await prJson(repo, updated), repository: `${repo.owner_name}/${repo.name}` });
    // Actions: PR siap review = event pull_request (ready_for_review).
    await triggerPullRequestRuns({ repo: triggerRepoOf(repo), number: pr.number, baseBranch: pr.base_branch, headBranch: pr.head_branch, headSha: pr.head_sha || "", action: "ready_for_review", actorId: user.id }).catch(() => undefined);
    return { pull: await prJson(repo, updated) };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/resolve", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { files?: Record<string, string>; message?: string };
    if (!b.files || typeof b.files !== "object" || !Object.keys(b.files).length) {
      throw badRequest("files map {path: content} is required");
    }
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    if (pr.state !== "open") throw badRequest("pull request is not open");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const newSha = await withTempClone(bare, async (dir) => {
      await gitIn(dir, ["config", "user.name", user.username]);
      await gitIn(dir, ["config", "user.email", await authorEmailForUser(user)]);
      await gitIn(dir, ["checkout", pr.head_branch]);
      await gitIn(dir, ["merge", pr.base_branch]).catch(() => undefined); // leave conflicts in tree
      for (const [filePath, content] of Object.entries(b.files as Record<string, string>)) {
        const full = path.join(dir, filePath);
        await fs.promises.mkdir(path.dirname(full), { recursive: true });
        await fs.promises.writeFile(full, content);
        await gitIn(dir, ["add", filePath]);
      }
      await gitIn(dir, ["commit", "-m", b.message || `Resolve conflicts in PR #${pr.number}`]);
      await gitIn(dir, ["push", "--quiet", "origin", `${pr.head_branch}:${pr.head_branch}`]);
      const { stdout } = await gitIn(dir, ["rev-parse", "HEAD"]);
      return stdout.trim();
    });
    await pool.query("UPDATE prs SET head_sha=$1, updated_at=now() WHERE id=$2", [newSha, pr.id]);
    // Resolve-conflict mendorong head branch via temp clone (tanpa git
    // hook) — picu push + pull_request (synchronize) eksplisit.
    await triggerPushRuns({ repo: triggerRepoOf(repo), ref: `refs/heads/${pr.head_branch}`, oldSha: pr.head_sha || "0000000000000000000000000000000000000000", newSha, actorId: user.id }).catch(() => undefined);
    return { ok: true, sha: newSha };
  });

  app.post("/api/v1/repos/:owner/:repo/pulls/:n/revert", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    if (pr.state !== "merged") throw badRequest("only a merged pull request can be reverted");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const revertBranch = `revert-${pr.number}`;
    if (await refExists(bare, `refs/heads/${revertBranch}`)) throw badRequest(`branch ${revertBranch} already exists`);
    const mergeSha = pr.head_sha;
    // Revert the merge commit on the base branch: the merge commit is HEAD
    // of base after merge (find it via log). Fall back to reverting head_sha range.
    const revertSha = await withTempClone(bare, async (dir) => {
      await gitIn(dir, ["config", "user.name", user.username]);
      await gitIn(dir, ["config", "user.email", await authorEmailForUser(user)]);
      await gitIn(dir, ["checkout", "-b", revertBranch, pr.base_branch]);
      const { stdout: logOut } = await gitIn(dir, ["log", "--format=%H %P", "-20", pr.base_branch]);
      let target: string | null = null;
      for (const line of logOut.split("\n")) {
        const [sha, parents] = line.split(" ");
        if (parents && parents.split(" ").length >= 2) { target = sha; break; }
      }
      if (target) {
        await gitIn(dir, ["revert", "-m", "1", "--no-edit", target]);
      } else if (mergeSha) {
        await gitIn(dir, ["revert", "--no-commit", mergeSha]).catch(() => undefined);
        await gitIn(dir, ["commit", "-m", `Revert PR #${pr.number}`]);
      } else {
        throw new Error("no merge commit found to revert");
      }
      await gitIn(dir, ["push", "--quiet", "origin", `${revertBranch}:${revertBranch}`]);
      const { stdout } = await gitIn(dir, ["rev-parse", "HEAD"]);
      return stdout.trim();
    });
    const n = await nextNumber("prs", repo.id);
    const { rows: nr } = await pool.query(
      `INSERT INTO prs (repo_id, number, title, body, base_branch, head_branch, head_sha, author_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [repo.id, n, `Revert "${pr.title}"`, `Reverts #${pr.number}`, pr.base_branch, revertBranch, revertSha, user.id],
    );
    return { pull: await prJson(repo, nr[0] as PrRow), revert_branch: revertBranch, revert_sha: revertSha };
  });

  // CODEOWNERS preview for a PR
  app.get("/api/v1/repos/:owner/:repo/pulls/:n/codeowners", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("pull request not found");
    const pr = rows[0] as PrRow;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const d = await diff3dot(bare, `refs/heads/${pr.base_branch}`, `refs/heads/${pr.head_branch}`);
    const owners = await codeownersForFiles(bare, `refs/heads/${pr.head_branch}`, d.files.map((f) => f.path));
    return { codeowners: owners };
  });
}
