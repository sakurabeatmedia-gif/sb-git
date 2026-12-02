/**
 * SB Git — Issues, labels, milestones (collab agent).
 * Routes follow docs/API-CONTRACT.md exactly.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  ApiError, badRequest, forbidden, notFound,
  requireAuth, requireRepoRead, requireRepoRole, requireRepoInteract, resolveRepo,
  nextNumber, notify, notifyMentions, notifyRepoWatchers, subscribe, logActivity,
  dispatchWebhooks, roleFor, type RepoRow, type AuthUser,
} from "../collab-shared";
import { triggerIssuesRuns, type TriggerRepo } from "../actions-trigger";

export const FIXES_RE = /(?:fixes|closes|resolves)\s+#(\d+)/gi;

function triggerRepoOf(repo: RepoRow): TriggerRepo {
  return { id: repo.id, owner: repo.owner_name, name: repo.name, isOrg: !!repo.org_id, defaultBranch: repo.default_branch };
}

/** Close issues referenced by "Fixes #n / Closes #n / Resolves #n" in a message. */
export async function closeIssuesFromMessage(
  repo: RepoRow,
  message: string,
  actorId: string,
): Promise<number[]> {
  const closed: number[] = [];
  const nums = new Set<number>();
  for (const m of message.matchAll(FIXES_RE)) nums.add(Number(m[1]));
  for (const n of nums) {
    const { rows } = await pool.query(
      "SELECT id, state FROM issues WHERE repo_id = $1 AND number = $2",
      [repo.id, n],
    );
    if (!rows.length || rows[0].state === "closed") continue;
    await pool.query(
      "UPDATE issues SET state='closed', close_reason='completed', closed_at=now(), updated_at=now() WHERE id=$1",
      [rows[0].id],
    );
    closed.push(n);
    await logActivity(repo.id, actorId, "issue_closed", `Issue #${n} closed via merged PR`, { number: n });
  }
  return closed;
}

async function issueJson(repo: RepoRow, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const labels = await pool.query(
    `SELECT l.id, l.name, l.color, l.description FROM labels l
        JOIN issue_labels il ON il.label_id = l.id WHERE il.issue_id = $1 ORDER BY l.name`,
    [row.id],
  );
  const counts = await pool.query(
    "SELECT count(*)::int AS c FROM issue_comments WHERE issue_id = $1",
    [row.id],
  );
  const author = await pool.query("SELECT username FROM users WHERE id = $1", [row.author_id]);
  const assignee = row.assignee_id
    ? await pool.query("SELECT username FROM users WHERE id = $1", [row.assignee_id])
    : { rows: [] };
  return {
    id: row.id, number: row.number, title: row.title, body: row.body,
    state: row.state, close_reason: row.close_reason,
    author: author.rows[0]?.username || null,
    assignee: assignee.rows[0]?.username || null,
    milestone_id: row.milestone_id, labels: labels.rows,
    comments: counts.rows[0].c,
    created_at: row.created_at, updated_at: row.updated_at, closed_at: row.closed_at,
    url: `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${row.number}`,
  };
}

export function registerIssueRoutes(app: FastifyInstance): void {
  // ---- labels ----
  app.get("/api/v1/repos/:owner/:repo/labels", async (req) => {
    const { repo } = await requireRepoRead(req, (req.params as { owner: string }).owner, (req.params as { repo: string }).repo);
    const { rows } = await pool.query(
      "SELECT id, name, color, description FROM labels WHERE repo_id=$1 ORDER BY name",
      [repo.id],
    );
    return { labels: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/labels", async (req) => {
    const { repo, user } = await requireRepoRole(req, (req.params as { owner: string }).owner, (req.params as { repo: string }).repo, "Triage");
    const b = (req.body || {}) as { name?: string; color?: string; description?: string };
    if (!b.name) throw badRequest("name is required");
    const color = (b.color || "ededed").replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(color)) throw badRequest("color must be a 6-digit hex value");
    try {
      const { rows } = await pool.query(
        "INSERT INTO labels (repo_id, name, color, description) VALUES ($1,$2,$3,$4) RETURNING id, name, color, description",
        [repo.id, b.name, color.toLowerCase(), b.description || ""],
      );
      return { label: rows[0] };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ApiError(409, "label already exists");
      throw err;
    }
  });

  app.patch("/api/v1/repos/:owner/:repo/labels/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const b = (req.body || {}) as { name?: string; color?: string; description?: string };
    const { rows } = await pool.query(
      `UPDATE labels SET name = COALESCE($2, name), color = COALESCE($3, color),
         description = COALESCE($4, description) WHERE id = $1 AND repo_id = $5
       RETURNING id, name, color, description`,
      [p.id, b.name || null, b.color ? b.color.replace(/^#/, "").toLowerCase() : null, b.description ?? null, repo.id],
    );
    if (!rows.length) throw notFound("label not found");
    return { label: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/labels/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rowCount } = await pool.query("DELETE FROM labels WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rowCount) throw notFound("label not found");
    return { ok: true };
  });

  // ---- milestones ----
  app.get("/api/v1/repos/:owner/:repo/milestones", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { state?: string };
    const where = q.state ? "AND state = $2" : "";
    const args: unknown[] = [repo.id];
    if (q.state) args.push(q.state);
    const { rows } = await pool.query(
      `SELECT m.*, (SELECT count(*)::int FROM issues i WHERE i.milestone_id = m.id) AS total,
              (SELECT count(*)::int FROM issues i WHERE i.milestone_id = m.id AND i.state='closed') AS closed
         FROM milestones m WHERE repo_id = $1 ${where} ORDER BY m.created_at`,
      args,
    );
    return {
      milestones: rows.map((r) => ({
        ...r,
        open: r.total - r.closed,
        progress: r.total ? Math.round((100 * r.closed) / r.total) : 0,
      })),
    };
  });

  app.post("/api/v1/repos/:owner/:repo/milestones", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const b = (req.body || {}) as { title?: string; description?: string; due_on?: string };
    if (!b.title) throw badRequest("title is required");
    const n = await nextNumber("milestones", repo.id);
    const { rows } = await pool.query(
      "INSERT INTO milestones (repo_id, number, title, description, due_on) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [repo.id, n, b.title, b.description || "", b.due_on || null],
    );
    return { milestone: { ...rows[0], total: 0, closed: 0, open: 0, progress: 0 } };
  });

  app.patch("/api/v1/repos/:owner/:repo/milestones/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const b = (req.body || {}) as { title?: string; description?: string; due_on?: string; state?: string };
    if (b.state && !["open", "closed"].includes(b.state)) throw badRequest("state must be open or closed");
    const { rows } = await pool.query(
      `UPDATE milestones SET title=COALESCE($2,title), description=COALESCE($3,description),
         due_on=COALESCE($4,due_on), state=COALESCE($5,state), updated_at=now()
       WHERE id=$1 AND repo_id=$6 RETURNING *`,
      [p.id, b.title || null, b.description ?? null, b.due_on || null, b.state || null, repo.id],
    );
    if (!rows.length) throw notFound("milestone not found");
    return { milestone: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/milestones/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rowCount } = await pool.query("DELETE FROM milestones WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rowCount) throw notFound("milestone not found");
    return { ok: true };
  });

  // ---- issues ----
  app.get("/api/v1/repos/:owner/:repo/issues", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { state?: string; label?: string; assignee?: string; author?: string; q?: string; sort?: string; limit?: string; offset?: string };
    const state = q.state || "open";
    const where: string[] = ["i.repo_id = $1"];
    const args: unknown[] = [repo.id];
    let idx = 2;
    if (state !== "all") { where.push(`i.state = $${idx++}`); args.push(state); }
    if (q.label) {
      where.push(`EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id=il.label_id WHERE il.issue_id=i.id AND l.name=$${idx++})`);
      args.push(q.label);
    }
    if (q.assignee) {
      if (q.assignee === "none") where.push("i.assignee_id IS NULL");
      else { where.push(`i.assignee_id = (SELECT id FROM users WHERE lower(username)=lower($${idx++}))`); args.push(q.assignee); }
    }
    if (q.author) { where.push(`i.author_id = (SELECT id FROM users WHERE lower(username)=lower($${idx++}))`); args.push(q.author); }
    if (q.q) { where.push(`(i.title ILIKE $${idx} OR i.body ILIKE $${idx})`); args.push(`%${q.q}%`); idx++; }
    const sortMap: Record<string, string> = {
      created: "i.created_at DESC", updated: "i.updated_at DESC",
      "created-asc": "i.created_at ASC", comments: "i.created_at DESC",
    };
    const order = sortMap[q.sort || "created"] || "i.created_at DESC";
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const { rows } = await pool.query(
      `SELECT i.* FROM issues i WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $${idx} OFFSET $${idx + 1}`,
      [...args, limit, offset],
    );
    const total = await pool.query(
      `SELECT count(*)::int AS c FROM issues i WHERE ${where.join(" AND ")}`, args,
    );
    return { issues: await Promise.all(rows.map((r) => issueJson(repo, r))), total: total.rows[0].c };
  });

  app.post("/api/v1/repos/:owner/:repo/issues", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    // R-8 (integrasi): repo arsip read-only — issue baru ditolak.
    if (repo.archived) throw forbidden("This repository has been archived. You can still view it, but you cannot push or make changes. Unarchive it in Settings to resume work.");
    const b = (req.body || {}) as { title?: string; body?: string; assignee?: string; milestone_id?: string; labels?: string[] };
    if (!b.title || !b.title.trim()) throw badRequest("title is required");
    const n = await nextNumber("issues", repo.id);
    let assigneeId: string | null = null;
    if (b.assignee) {
      const u = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [b.assignee]);
      if (!u.rows.length) throw badRequest(`unknown user: ${b.assignee}`);
      assigneeId = u.rows[0].id;
    }
    const { rows } = await pool.query(
      `INSERT INTO issues (repo_id, number, title, body, author_id, assignee_id, milestone_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [repo.id, n, b.title.trim(), b.body || "", user.id, assigneeId, b.milestone_id || null],
    );
    const issue = rows[0];
    if (Array.isArray(b.labels)) {
      for (const name of b.labels) {
        const l = await pool.query("SELECT id FROM labels WHERE repo_id=$1 AND name=$2", [repo.id, name]);
        if (l.rows.length) {
          await pool.query("INSERT INTO issue_labels (issue_id, label_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [issue.id, l.rows[0].id]);
        }
      }
    }
    await subscribe(user.id, repo.id, "author");
    if (assigneeId) {
      await subscribe(assigneeId, repo.id, "assign");
      await notify({ userId: assigneeId, repoId: repo.id, type: "issue", reason: "assign", title: `Assigned: ${issue.title} (#${n})`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${n}`, actorId: user.id, refType: "issue", refNumber: n });
    }
    await notifyMentions(b.body || "", repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${n}`, "issue", n, `Mentioned in #${n}: ${issue.title}`);
    // Ronde 6, P1-B: watcher repo diberitahu tentang issue baru (alasan
    // email "new_issue") — sebelumnya hanya assignee + mention.
    await notifyRepoWatchers(repo, user.id, {
      type: "issue", reason: "new_issue",
      title: `New issue #${n}: ${issue.title}`,
      url: `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${n}`,
      refType: "issue", refNumber: n,
    });
    await logActivity(repo.id, user.id, "issue_opened", `Issue #${n}: ${issue.title}`, { number: n });
    await dispatchWebhooks(repo.id, "issues", { action: "opened", issue: await issueJson(repo, issue), repository: `${repo.owner_name}/${repo.name}` });
    // Actions (Tim SB Git Parity, A-5): `issues` event, activity
    // `opened`. Best-effort: trigger gagal tidak boleh menggagalkan
    // issue yang sudah dibuat.
    await triggerIssuesRuns({ repo: triggerRepoOf(repo), number: n, type: "opened", actorId: user.id }).catch(() => undefined);
    return { issue: await issueJson(repo, issue) };
  });

  app.get("/api/v1/repos/:owner/:repo/issues/:n", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("issue not found");
    const comments = await pool.query(
      `SELECT c.*, u.username AS author FROM issue_comments c JOIN users u ON u.id=c.author_id
        WHERE c.issue_id=$1 ORDER BY c.created_at`,
      [rows[0].id],
    );
    return { issue: await issueJson(repo, rows[0]), comments: comments.rows };
  });

  app.patch("/api/v1/repos/:owner/:repo/issues/:n", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const b = (req.body || {}) as { title?: string; body?: string; state?: string; close_reason?: string; assignee?: string; milestone_id?: string | null; labels?: string[] };
    const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("issue not found");
    const issue = rows[0];
    if (b.state && !["open", "closed"].includes(b.state)) throw badRequest("state must be open or closed");
    if (b.close_reason && !["completed", "not_planned", "duplicate"].includes(b.close_reason)) throw badRequest("invalid close_reason");
    let assigneeId: string | null | undefined;
    if (b.assignee !== undefined) {
      if (b.assignee === null || b.assignee === "") assigneeId = null;
      else {
        const u = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [b.assignee]);
        if (!u.rows.length) throw badRequest(`unknown user: ${b.assignee}`);
        assigneeId = u.rows[0].id;
      }
    }
    const sets: string[] = ["updated_at=now()"];
    const params: unknown[] = [issue.id];
    const pushSet = (sql: string, val: unknown) => { params.push(val); sets.push(sql.replace("?", `$${params.length}`)); };
    if (b.title !== undefined) pushSet("title=?", b.title);
    if (b.body !== undefined) pushSet("body=?", b.body);
    if (b.state !== undefined) pushSet("state=?", b.state);
    if (b.close_reason !== undefined) pushSet("close_reason=?", b.close_reason);
    if (assigneeId !== undefined) pushSet("assignee_id=?", assigneeId);
    if (b.milestone_id !== undefined) pushSet("milestone_id=?", b.milestone_id);
    if (b.state === "closed") sets.push("closed_at=now()");
    if (b.state === "open") sets.push("closed_at=NULL");
    const { rows: upd } = await pool.query(
      `UPDATE issues SET ${sets.join(", ")} WHERE id=$1 RETURNING *`,
      params,
    );
    if (Array.isArray(b.labels)) {
      await pool.query("DELETE FROM issue_labels WHERE issue_id=$1", [issue.id]);
      for (const name of b.labels) {
        const l = await pool.query("SELECT id FROM labels WHERE repo_id=$1 AND name=$2", [repo.id, name]);
        if (l.rows.length) await pool.query("INSERT INTO issue_labels (issue_id, label_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [issue.id, l.rows[0].id]);
      }
    }
    const fresh = upd[0];
    // Actions (Tim SB Git Parity, A-5): `issues` event. Hanya transisi
    // nyata yang memicu: open -> closed, closed -> open, label
    // dipasang, atau edit lain. Best-effort.
    {
      let activity: "closed" | "reopened" | "labeled" | "edited" | null = null;
      if (b.state === "closed" && issue.state !== "closed") activity = "closed";
      else if (b.state === "open" && issue.state === "closed") activity = "reopened";
      else if (Array.isArray(b.labels)) activity = "labeled";
      else if (b.title !== undefined || b.body !== undefined || b.assignee !== undefined || b.milestone_id !== undefined) activity = "edited";
      if (activity) await triggerIssuesRuns({ repo: triggerRepoOf(repo), number: fresh.number, type: activity, actorId: user.id }).catch(() => undefined);
    }
    if (assigneeId && assigneeId !== issue.assignee_id) {
      await subscribe(assigneeId, repo.id, "assign");
      await notify({ userId: assigneeId, repoId: repo.id, type: "issue", reason: "assign", title: `Assigned: ${fresh.title} (#${fresh.number})`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${fresh.number}`, actorId: user.id, refType: "issue", refNumber: fresh.number });
    }
    if (b.state === "closed" && issue.state !== "closed") {
      await logActivity(repo.id, user.id, "issue_closed", `Issue #${fresh.number} closed`, { number: fresh.number });
    }
    await dispatchWebhooks(repo.id, "issues", { action: b.state || "edited", issue: await issueJson(repo, fresh), repository: `${repo.owner_name}/${repo.name}` });
    return { issue: await issueJson(repo, fresh) };
  });

  app.post("/api/v1/repos/:owner/:repo/issues/:n/comments", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { body?: string };
    if (!b.body || !b.body.trim()) throw badRequest("body is required");
    const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("issue not found");
    const issue = rows[0];
    const { rows: c } = await pool.query(
      "INSERT INTO issue_comments (issue_id, author_id, body) VALUES ($1,$2,$3) RETURNING *",
      [issue.id, user.id, b.body],
    );
    await subscribe(user.id, repo.id, "comment");
    // notify author + assignee + previous commenters (not self)
    const watchers = await pool.query(
      `SELECT DISTINCT author_id FROM issue_comments WHERE issue_id=$1
        UNION SELECT author_id FROM issues WHERE id=$1
        UNION SELECT assignee_id FROM issues WHERE id=$1 AND assignee_id IS NOT NULL`,
      [issue.id],
    );
    for (const w of watchers.rows) {
      if (w.author_id && w.author_id !== user.id) {
        await notify({ userId: w.author_id, repoId: repo.id, type: "issue", reason: "comment", title: `New comment on #${issue.number}: ${issue.title}`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${issue.number}`, actorId: user.id, refType: "issue", refNumber: issue.number });
      }
    }
    await notifyMentions(b.body, repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${issue.number}`, "issue", issue.number, `Mentioned in #${issue.number}: ${issue.title}`);
    return { comment: { ...c[0], author: user.username } };
  });

  app.get("/api/v1/repos/:owner/:repo/issues/:n/comments", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows: iss } = await pool.query("SELECT id FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!iss.length) throw notFound("issue not found");
    const { rows } = await pool.query(
      `SELECT c.*, u.username AS author FROM issue_comments c JOIN users u ON u.id=c.author_id
        WHERE c.issue_id=$1 ORDER BY c.created_at`, [iss[0].id],
    );
    return { comments: rows };
  });
}
