/**
 * SB Git — Actions automatic triggers (Tim SB Git Lanjutan, ronde 6).
 *
 * GitHub parity for the two events every workflow uses daily:
 *  - `push`: a push to any branch/tag runs every workflow whose `on:`
 *    declares `push` (and whose branches/paths filters match).
 *  - `pull_request`: opening a PR, pushing to its head branch
 *    ("synchronize") or reopening it runs every workflow whose `on:`
 *    declares `pull_request` (branches filter = base branch, types
 *    filter = opened/synchronize/reopened).
 *
 * Entry points:
 *  - the `post-receive` hook (git push over HTTP) — see git-actions-hook.ts
 *  - web file commits + uploads (routes/repos.ts, plumbing bypasses hooks)
 *  - PR create / reopen / merge (routes/prs.ts)
 *
 * Rules kept from the manual dispatch path: Actions disabled for the
 * repo (permissions=none) never triggers; a run is never created twice
 * for the same (workflow, head SHA, event) — the hook and the explicit
 * call sites can both fire for one push, and GitHub also runs a given
 * commit's workflow once per event. A trigger failure must never fail
 * the push / PR / file operation that caused it: every public function
 * here is best-effort and callers wrap it in try/catch.
 */
import { pool } from "./collab-shared";
import {
  actionsPermissions,
  dispatchWebhooks,
  git,
  listTreeFiles,
  logActivity,
  repoBarePath,
  showFile,
} from "./collab-shared";
import { parseWorkflow, type Workflow } from "./workflow-parse";
import { createRun } from "./routes/actions";

export interface TriggerRepo {
  id: string;
  owner: string;
  name: string;
  isOrg: boolean;
  defaultBranch: string;
}

const ZERO_SHA = "0000000000000000000000000000000000000000";

/** Resolve owner/name (user or org) to a TriggerRepo, or null. */
export async function resolveTriggerRepo(owner: string, name: string): Promise<TriggerRepo | null> {
  const r = await pool.query(
    `SELECT r.id, r.name, r.default_branch, r.org_id,
            COALESCE(u.username, o.slug) AS owner_name
       FROM repos r
       LEFT JOIN users u ON u.id = r.owner_id
       LEFT JOIN orgs o ON o.id = r.org_id
      WHERE r.name = $2 AND (LOWER(u.username) = LOWER($1) OR LOWER(o.slug) = LOWER($1))`,
    [owner, name],
  );
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return {
    id: row.id as string,
    owner: row.owner_name as string,
    name: row.name as string,
    isOrg: !!row.org_id,
    defaultBranch: (row.default_branch as string) || "main",
  };
}

/**
 * GitHub-style glob for branches/paths filters: `*` matches any run of
 * characters except `/`, `**` matches across `/`, `?` matches one
 * character except `/`. A pattern without a slash matches a basename
 * segment the same way GitHub's `paths` filter does (e.g. `*.md`
 * matches `docs/a.md` only when written `**.md` — plain `*.md` matches
 * a file at the root; keep the GitHub semantics, do not guess).
 */
export function globMatch(pattern: string, value: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches zero or more directories; trailing `**` anything.
        if (pattern[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i++; }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(value);
}

/**
 * Does this parsed workflow fire for the event? `branch` is the pushed
 * branch (push) or the PR base branch (pull_request); null for tag
 * pushes, where a branches filter never matches (GitHub runs
 * unfiltered `on: push` workflows for tags). `changedFiles` is null
 * when the file list could not be computed — then a paths filter
 * cannot be proven to match, so the workflow is skipped only when it
 * HAS a paths filter (fail closed on the filter, not on the run).
 */
export function workflowMatchesEvent(
  wf: Workflow,
  event: "push" | "pull_request",
  branch: string | null,
  changedFiles: string[] | null,
  type?: string,
): boolean {
  if (!wf.on.includes(event)) return false;
  const cfg = wf.onEvents?.[event] || {};
  if (type && cfg.types && cfg.types.length && !cfg.types.includes(type)) return false;
  if (branch !== null) {
    if (cfg.branches && cfg.branches.length && !cfg.branches.some((p) => globMatch(p, branch))) return false;
    if (cfg["branches-ignore"] && cfg["branches-ignore"].length && cfg["branches-ignore"].some((p) => globMatch(p, branch))) return false;
  } else if (cfg.branches && cfg.branches.length) {
    return false;
  }
  if (changedFiles !== null) {
    if (cfg.paths && cfg.paths.length && !changedFiles.some((f) => cfg.paths!.some((p) => globMatch(p, f)))) return false;
    if (cfg["paths-ignore"] && cfg["paths-ignore"].length && changedFiles.some((f) => cfg["paths-ignore"]!.some((p) => globMatch(p, f)))) return false;
  } else if ((cfg.paths && cfg.paths.length) || (cfg["paths-ignore"] && cfg["paths-ignore"].length)) {
    return false;
  }
  return true;
}

async function loadWorkflowsAtRef(bare: string, ref: string): Promise<Array<{ file: string; wf: Workflow }>> {
  const files = (await listTreeFiles(bare, ref, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f));
  const out: Array<{ file: string; wf: Workflow }> = [];
  for (const f of files) {
    const content = await showFile(bare, ref, f);
    if (!content) continue;
    try {
      const wf = parseWorkflow(content);
      if (wf.jobs.length) out.push({ file: f, wf });
    } catch {
      // Unparseable workflow: the workflow list endpoint already
      // surfaces parse_error; an auto-trigger must not fail the push.
    }
  }
  return out;
}

/** Files changed by a push oldSha..newSha (null when uncomputable). */
export async function changedFilesForPush(bare: string, oldSha: string, newSha: string): Promise<string[] | null> {
  try {
    if (oldSha === ZERO_SHA) {
      const { stdout } = await git(["diff", "--name-only", "--root", newSha], bare);
      return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    }
    const { stdout } = await git(["diff", "--name-only", `${oldSha}..${newSha}`], bare);
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** Files changed by a PR (merge-base(base, head)..head), null when uncomputable. */
export async function changedFilesForPr(bare: string, base: string, head: string): Promise<string[] | null> {
  try {
    const mb = await git(["merge-base", `refs/heads/${base}`, `refs/heads/${head}`], bare);
    const baseSha = mb.stdout.trim();
    if (!baseSha) return null;
    const { stdout } = await git(["diff", "--name-only", `${baseSha}..refs/heads/${head}`], bare);
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

export interface TriggerEventOpts {
  repo: TriggerRepo;
  event: "push" | "pull_request";
  /** Full ref the workflow files are read from, e.g. refs/heads/main. */
  ref: string;
  headSha: string;
  /** Pushed branch (push) or PR base branch (pull_request); null = tag push. */
  branch: string | null;
  changedFiles?: string[] | null;
  /** pull_request activity type: opened | synchronize | reopened. */
  type?: string;
  actorId?: string | null;
}

/**
 * Create one run per matching workflow for the event. Returns the
 * created run ids (empty when nothing matched, Actions are disabled,
 * or a run for the same workflow+SHA+event already exists).
 */
export async function triggerEventRuns(opts: TriggerEventOpts): Promise<string[]> {
  if ((await actionsPermissions(opts.repo.id)) === "none") return [];
  const bare = repoBarePath(opts.repo.owner, opts.repo.name, opts.repo.isOrg);
  const workflows = await loadWorkflowsAtRef(bare, opts.ref);
  const created: string[] = [];
  for (const { file, wf } of workflows) {
    if (!workflowMatchesEvent(wf, opts.event, opts.branch, opts.changedFiles ?? null, opts.type)) continue;
    const name = file.split("/").pop()!;
    const dup = await pool.query(
      "SELECT id FROM action_runs WHERE repo_id=$1 AND workflow_path=$2 AND head_sha=$3 AND event=$4",
      [opts.repo.id, file, opts.headSha, opts.event],
    );
    if (dup.rows.length) continue;
    const run = await createRun(
      opts.repo.id, opts.repo.owner, opts.repo.name, wf, name,
      opts.ref, opts.event, {}, opts.actorId ?? null, opts.headSha,
    );
    created.push(run.id);
    await dispatchWebhooks(opts.repo.id, "workflow_run", {
      action: "requested", workflow: wf.name || name,
      head_sha: opts.headSha, event: opts.event,
    }).catch(() => undefined);
  }
  if (created.length) {
    await logActivity(
      opts.repo.id, opts.actorId ?? null, "action_trigger",
      `Actions triggered (${opts.event}): ${created.length} run(s)`,
      { event: opts.event, ref: opts.ref, runs: created },
    ).catch(() => undefined);
  }
  return created;
}

export interface TriggerPushOpts {
  repo: TriggerRepo;
  /** Full ref, e.g. refs/heads/main or refs/tags/v1. */
  ref: string;
  oldSha: string;
  newSha: string;
  actorId?: string | null;
}

/**
 * Push event: run matching `push` workflows, then `pull_request`
 * (synchronize) workflows for every open PR whose head branch was
 * just pushed. Deletions never trigger. Also refreshes each affected
 * open PR's stored head_sha — GitHub updates the PR head on push, and
 * merge checks read that column.
 */
export async function triggerPushRuns(opts: TriggerPushOpts): Promise<string[]> {
  if (opts.newSha === ZERO_SHA) return [];
  const isBranch = opts.ref.startsWith("refs/heads/");
  const isTag = opts.ref.startsWith("refs/tags/");
  if (!isBranch && !isTag) return [];
  const branch = isBranch ? opts.ref.slice("refs/heads/".length) : null;
  const bare = repoBarePath(opts.repo.owner, opts.repo.name, opts.repo.isOrg);
  const changedFiles = await changedFilesForPush(bare, opts.oldSha, opts.newSha);
  const created = await triggerEventRuns({
    repo: opts.repo, event: "push", ref: opts.ref, headSha: opts.newSha,
    branch, changedFiles, actorId: opts.actorId ?? null,
  });
  if (isBranch && branch) {
    const prs = await pool.query(
      "SELECT number, base_branch, head_branch, head_sha FROM prs WHERE repo_id=$1 AND state='open' AND head_branch=$2",
      [opts.repo.id, branch],
    );
    for (const pr of prs.rows) {
      await pool.query(
        "UPDATE prs SET head_sha=$2, updated_at=now() WHERE repo_id=$1 AND number=$3",
        [opts.repo.id, opts.newSha, pr.number],
      ).catch(() => undefined);
      const prFiles = await changedFilesForPr(bare, pr.base_branch as string, pr.head_branch as string);
      const prRuns = await triggerEventRuns({
        repo: opts.repo, event: "pull_request", ref: `refs/heads/${pr.head_branch as string}`,
        headSha: opts.newSha, branch: pr.base_branch as string,
        changedFiles: prFiles, type: "synchronize", actorId: opts.actorId ?? null,
      }).catch(() => [] as string[]);
      created.push(...prRuns);
    }
  }
  return created;
}

export interface TriggerPrOpts {
  repo: TriggerRepo;
  number: number;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  action: "opened" | "synchronize" | "reopened" | "ready_for_review";
  actorId?: string | null;
}

/** pull_request event for one PR (opened / synchronize / reopened / ready_for_review). */
export async function triggerPullRequestRuns(opts: TriggerPrOpts): Promise<string[]> {
  const bare = repoBarePath(opts.repo.owner, opts.repo.name, opts.repo.isOrg);
  const changedFiles = await changedFilesForPr(bare, opts.baseBranch, opts.headBranch);
  return triggerEventRuns({
    repo: opts.repo, event: "pull_request", ref: `refs/heads/${opts.headBranch}`,
    headSha: opts.headSha, branch: opts.baseBranch,
    changedFiles, type: opts.action, actorId: opts.actorId ?? null,
  });
}
