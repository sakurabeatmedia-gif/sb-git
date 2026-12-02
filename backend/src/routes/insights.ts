/**
 * SB Git — Insights (collab agent): pulse, contributors, commits/week,
 * code frequency (git log --numstat), traffic (request log), network
 * (fork graph), community checklist. Traffic counts come from the
 * request log this module records via an onResponse hook.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  requireRepoRead, requireRepoRoleOr404, git, repoBarePath, showFile,
} from "../collab-shared";

export function registerInsightsRoutes(app: FastifyInstance): void {
  // Traffic: log repo page + git HTTP hits (best-effort, never breaks a request).
  app.addHook("onResponse", async (req, reply) => {
    try {
      const m = req.url.match(/^\/api\/v1\/repos\/([^/]+)\/([^/?]+)/) || req.url.match(/^\/([^/]+)\/([^/]+)\.git\//);
      if (!m) return;
      const owner = decodeURIComponent(m[1]);
      const repoName = decodeURIComponent(m[2]);
      const { rows } = await pool.query(
        `SELECT r.id FROM repos r LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE lower(r.name)=lower($2) AND (lower(u.username)=lower($1) OR lower(o.slug)=lower($1))`,
        [owner, repoName],
      );
      if (!rows.length) return;
      await pool.query(
        "INSERT INTO request_logs (repo_id, path, method, status) VALUES ($1,$2,$3,$4)",
        [rows[0].id, req.url.split("?")[0], req.method, reply.statusCode],
      );
    } catch { /* traffic logging must never fail a request */ }
  });

  const base = "/api/v1/repos/:owner/:repo/insights";

  app.get(`${base}/pulse`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const since = "now() - interval '7 days'";
    const q = async (sql: string) => (await pool.query(sql, [repo.id])).rows[0]?.c || 0;
    const openedIssues = await q(`SELECT count(*)::int AS c FROM issues WHERE repo_id=$1 AND created_at >= ${since}`);
    const closedIssues = await q(`SELECT count(*)::int AS c FROM issues WHERE repo_id=$1 AND closed_at >= ${since}`);
    const openedPrs = await q(`SELECT count(*)::int AS c FROM prs WHERE repo_id=$1 AND created_at >= ${since}`);
    const mergedPrs = await q(`SELECT count(*)::int AS c FROM prs WHERE repo_id=$1 AND merged_at >= ${since}`);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    let commits = 0;
    try {
      const { stdout } = await git(["rev-list", "--count", "--since=7 days ago", "HEAD"], bare);
      commits = Number(stdout.trim()) || 0;
    } catch { commits = 0; }
    const authors = await pool.query(
      `SELECT u.username, count(*)::int AS events FROM activities a JOIN users u ON u.id=a.user_id
        WHERE a.repo_id=$1 AND a.created_at >= ${since} GROUP BY u.username ORDER BY events DESC LIMIT 10`,
      [repo.id],
    );
    return { period: "7d", opened_issues: openedIssues, closed_issues: closedIssues, opened_prs: openedPrs, merged_prs: mergedPrs, commits, active_authors: authors.rows };
  });

  app.get(`${base}/contributors`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const { stdout } = await git(["log", "--format=%an%x00%ae%x00%at", "HEAD"], bare).catch(() => ({ stdout: "", stderr: "" }));
    const map = new Map<string, { name: string; email: string; commits: number; last_commit: string }>();
    for (const line of stdout.split("\n").filter(Boolean)) {
      const [name, email, at] = line.split("\x00");
      const key = email || name;
      const cur = map.get(key) || { name, email, commits: 0, last_commit: "" };
      cur.commits++;
      const d = new Date(Number(at) * 1000).toISOString();
      if (!cur.last_commit || d > cur.last_commit) cur.last_commit = d;
      map.set(key, cur);
    }
    return { contributors: [...map.values()].sort((a, b) => b.commits - a.commits) };
  });

  app.get(`${base}/commits`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { weeks?: string };
    const weeks = Math.min(Math.max(Number(q.weeks) || 52, 1), 104);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const { stdout } = await git(["log", "--format=%at", `--since=${weeks} weeks ago`, "HEAD"], bare).catch(() => ({ stdout: "", stderr: "" }));
    const now = Date.now();
    const buckets = new Array<number>(weeks).fill(0);
    for (const line of stdout.split("\n").filter(Boolean)) {
      const t = Number(line) * 1000;
      const w = Math.floor((now - t) / (7 * 24 * 3600 * 1000));
      if (w >= 0 && w < weeks) buckets[weeks - 1 - w]++;
    }
    const start = new Date(now - (weeks - 1) * 7 * 24 * 3600 * 1000);
    return {
      weeks: buckets.map((count, i) => ({
        week_start: new Date(start.getTime() + i * 7 * 24 * 3600 * 1000).toISOString().slice(0, 10),
        commits: count,
      })),
    };
  });

  app.get(`${base}/frequency`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { weeks?: string };
    const weeks = Math.min(Math.max(Number(q.weeks) || 52, 1), 104);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const { stdout } = await git(["log", "--format=COMMIT %at", "--numstat", `--since=${weeks} weeks ago`, "HEAD"], bare).catch(() => ({ stdout: "", stderr: "" }));
    const now = Date.now();
    const buckets = Array.from({ length: weeks }, () => ({ additions: 0, deletions: 0 }));
    let curWeek = -1;
    for (const line of stdout.split("\n")) {
      const cm = line.match(/^COMMIT (\d+)$/);
      if (cm) {
        const t = Number(cm[1]) * 1000;
        const w = Math.floor((now - t) / (7 * 24 * 3600 * 1000));
        curWeek = w >= 0 && w < weeks ? weeks - 1 - w : -1;
        continue;
      }
      if (curWeek < 0) continue;
      const nm = line.match(/^(\d+|-)\t(\d+|-)\t/);
      if (nm) {
        buckets[curWeek].additions += nm[1] === "-" ? 0 : Number(nm[1]);
        buckets[curWeek].deletions += nm[2] === "-" ? 0 : Number(nm[2]);
      }
    }
    const start = new Date(now - (weeks - 1) * 7 * 24 * 3600 * 1000);
    return {
      weeks: buckets.map((b, i) => ({
        week_start: new Date(start.getTime() + i * 7 * 24 * 3600 * 1000).toISOString().slice(0, 10),
        additions: b.additions, deletions: b.deletions,
      })),
    };
  });

  app.get(`${base}/traffic`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    // GitHub parity: Insights → Traffic is only for users with push
    // (Write+) access. Anonymous / Read-only viewers get a 404, so the
    // endpoint also stops leaking whether a private repo exists.
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Write");
    const views = await pool.query(
      `SELECT date_trunc('day', created_at)::date AS day, count(*)::int AS views
         FROM request_logs WHERE repo_id=$1 AND created_at >= now() - interval '14 days'
         AND path NOT LIKE '%.git/%' GROUP BY 1 ORDER BY 1`,
      [repo.id],
    );
    const clones = await pool.query(
      `SELECT date_trunc('day', created_at)::date AS day, count(*)::int AS clones
         FROM request_logs WHERE repo_id=$1 AND created_at >= now() - interval '14 days'
         AND path LIKE '%.git/%' GROUP BY 1 ORDER BY 1`,
      [repo.id],
    );
    const top = await pool.query(
      `SELECT path, count(*)::int AS hits FROM request_logs
        WHERE repo_id=$1 AND created_at >= now() - interval '14 days'
        GROUP BY path ORDER BY hits DESC LIMIT 10`,
      [repo.id],
    );
    return { period: "14d", views: views.rows, clones: clones.rows, top_paths: top.rows, note: "Traffic is counted from this server's own request log; clones are counted from git HTTP requests." };
  });

  app.get(`${base}/network`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const forks = await pool.query(
      `SELECT r.id, r.name, COALESCE(u.username, o.slug) AS owner, r.created_at
         FROM repos r LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
        WHERE r.forked_from = $1 ORDER BY r.created_at`,
      [repo.id],
    ).catch(() => ({ rows: [] }));
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    let commits = 0;
    try {
      const { stdout } = await git(["rev-list", "--count", "HEAD"], bare);
      commits = Number(stdout.trim()) || 0;
    } catch { commits = 0; }
    return {
      repo: `${repo.owner_name}/${repo.name}`, commits,
      forked_from: repo.forked_from,
      forks: forks.rows,
      note: "Network graph lists direct forks recorded in the database; the commit DAG is read from the bare repo.",
    };
  });

  app.get(`${base}/community`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const ref = `refs/heads/${repo.default_branch}`;
    const checks: { name: string; present: boolean; path: string | null }[] = [];
    const candidates: [string, string[]][] = [
      ["README", ["README.md", "README", "README.txt"]],
      ["Licence", ["LICENSE", "LICENSE.md", "LICENSE.txt"]],
      ["Code of Conduct", ["CODE_OF_CONDUCT.md", "CODE_OF_CONDUCT"]],
      ["Contributing guide", ["CONTRIBUTING.md", "CONTRIBUTING", ".github/CONTRIBUTING.md"]],
      ["Issue templates", [".github/ISSUE_TEMPLATE.md", ".github/ISSUE_TEMPLATE"]],
      ["Pull request template", [".github/PULL_REQUEST_TEMPLATE.md", "PULL_REQUEST_TEMPLATE.md"]],
      ["Security policy", ["SECURITY.md", ".github/SECURITY.md"]],
    ];
    for (const [name, paths] of candidates) {
      let found: string | null = null;
      for (const fp of paths) {
        if (await showFile(bare, ref, fp)) { found = fp; break; }
      }
      checks.push({ name, present: !!found, path: found });
    }
    const done = checks.filter((c) => c.present).length;
    return { checklist: checks, score: `${done}/${checks.length}`, complete: done === checks.length };
  });

  app.get("/api/v1/activity", async (req) => {
    const q = req.query as { repo?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    let repoId: string | null = null;
    if (q.repo) {
      const [o, r] = q.repo.split("/");
      if (o && r) {
        // A repo-scoped feed must respect that repo's visibility:
        // public repos stay public, private repos need read access.
        // requireRepoRead throws 404 for both missing and private
        // repos, so this also stops the endpoint being an oracle for
        // whether a private repo exists.
        repoId = (await requireRepoRead(req, o, r)).repo.id;
      }
    }
    const { rows } = await pool.query(
      repoId
        ? `SELECT a.*, u.username AS actor, COALESCE(ru.username, ro.slug) AS owner, r.name AS repo_name
             FROM activities a LEFT JOIN users u ON u.id=a.user_id
             LEFT JOIN repos r ON r.id=a.repo_id
             LEFT JOIN users ru ON ru.id=r.owner_id LEFT JOIN orgs ro ON ro.id=r.org_id
            WHERE a.repo_id=$1 ORDER BY a.created_at DESC LIMIT $2`
        : `SELECT a.*, u.username AS actor, COALESCE(ru.username, ro.slug) AS owner, r.name AS repo_name
             FROM activities a LEFT JOIN users u ON u.id=a.user_id
             LEFT JOIN repos r ON r.id=a.repo_id
             LEFT JOIN users ru ON ru.id=r.owner_id LEFT JOIN orgs ro ON ro.id=r.org_id
            WHERE r.visibility='public' OR r.id IS NULL ORDER BY a.created_at DESC LIMIT $1`,
      repoId ? [repoId, limit] : [limit],
    );
    return { activity: rows };
  });
}
