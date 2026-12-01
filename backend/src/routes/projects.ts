/**
 * SB Git — Projects: board + table views, custom fields, items
 * (issue / PR / draft), filter/sort (collab agent).
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRead, requireRepoRole,
  logActivity,
} from "../collab-shared";

export function registerProjectRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/projects", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT pr.*, (SELECT count(*)::int FROM project_items i WHERE i.project_id=pr.id) AS items
         FROM projects pr WHERE pr.repo_id=$1 ORDER BY pr.created_at`,
      [repo.id],
    );
    return { projects: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/projects", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { title?: string; description?: string };
    if (!b.title) throw badRequest("title is required");
    const { rows } = await pool.query(
      "INSERT INTO projects (repo_id, owner_id, title, description) VALUES ($1,$2,$3,$4) RETURNING *",
      [repo.id, user.id, b.title, b.description || ""],
    );
    // Default Status field, like GitHub's built-in Status column.
    await pool.query(
      "INSERT INTO project_fields (project_id, name, type, options) VALUES ($1,'Status','single_select',$2)",
      [rows[0].id, JSON.stringify(["Todo", "In Progress", "Done"])],
    );
    await logActivity(repo.id, user.id, "project_created", `Project ${b.title} created`, { project_id: rows[0].id });
    return { project: rows[0] };
  });

  app.get("/api/v1/repos/:owner/:repo/projects/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { view?: string; status?: string; sort?: string };
    const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    const fields = await pool.query("SELECT * FROM project_fields WHERE project_id=$1 ORDER BY created_at", [p.id]);
    const where = ["i.project_id = $1"];
    const args: unknown[] = [p.id];
    if (q.status) { where.push(`i.status = $${args.length + 1}`); args.push(q.status); }
    const sort = q.sort === "created-asc" ? "i.created_at ASC" : q.sort === "title" ? "i.title ASC" : "i.position ASC, i.created_at ASC";
    const items = await pool.query(
      `SELECT i.*, iss.number AS issue_number, iss.title AS issue_title, iss.state AS issue_state,
              pr.number AS pr_number, pr.title AS pr_title, pr.state AS pr_state
         FROM project_items i
         LEFT JOIN issues iss ON iss.id=i.issue_id
         LEFT JOIN prs pr ON pr.id=i.pr_id
        WHERE ${where.join(" AND ")} ORDER BY ${sort}`,
      args,
    );
    if ((q.view || "board") === "board") {
      const board: Record<string, unknown[]> = {};
      for (const it of items.rows) {
        (board[it.status] ||= []).push(it);
      }
      return { project: rows[0], fields: fields.rows, view: "board", board };
    }
    return { project: rows[0], fields: fields.rows, view: "table", items: items.rows };
  });

  app.post("/api/v1/repos/:owner/:repo/projects/:id/items", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { type?: string; number?: number; title?: string; status?: string };
    const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    let issueId: string | null = null;
    let prId: string | null = null;
    let title = b.title || "";
    let itemType = b.type || "draft";
    if (itemType === "issue") {
      if (!b.number) throw badRequest("number is required for an issue item");
      const iss = await pool.query("SELECT id, title FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, b.number]);
      if (!iss.rows.length) throw notFound("issue not found");
      issueId = iss.rows[0].id; title = iss.rows[0].title;
    } else if (itemType === "pr") {
      if (!b.number) throw badRequest("number is required for a pr item");
      const pr = await pool.query("SELECT id, title FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, b.number]);
      if (!pr.rows.length) throw notFound("pull request not found");
      prId = pr.rows[0].id; title = pr.rows[0].title;
    } else if (itemType !== "draft") {
      throw badRequest("type must be issue, pr or draft");
    } else if (!title) {
      throw badRequest("title is required for a draft item");
    }
    const pos = await pool.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM project_items WHERE project_id=$1", [p.id]);
    const { rows: it } = await pool.query(
      `INSERT INTO project_items (project_id, item_type, issue_id, pr_id, title, status, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [p.id, itemType, issueId, prId, title, b.status || "Todo", Number(pos.rows[0].n)],
    );
    await logActivity(repo.id, user.id, "project_item_added", `Item added to project ${rows[0].title}`, { project_id: p.id });
    return { item: it[0] };
  });

  app.patch("/api/v1/repos/:owner/:repo/projects/:id/items/:item", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; item: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { status?: string; column?: string; title?: string; field_values?: Record<string, unknown>; position?: number };
    const status = b.status || b.column;
    const { rows } = await pool.query(
      `UPDATE project_items SET status=COALESCE($2,status), title=COALESCE($3,title),
         field_values=COALESCE($4,field_values), position=COALESCE($5,position)
       WHERE id=$1 AND project_id=$6 RETURNING *`,
      [p.item, status || null, b.title || null, b.field_values ? JSON.stringify(b.field_values) : null, b.position ?? null, p.id],
    );
    if (!rows.length) throw notFound("project item not found");
    void repo;
    return { item: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/projects/:id/items/:item", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; item: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rowCount } = await pool.query("DELETE FROM project_items WHERE id=$1 AND project_id=$2", [p.item, p.id]);
    if (!rowCount) throw notFound("project item not found");
    void repo;
    return { ok: true };
  });

  app.post("/api/v1/repos/:owner/:repo/projects/:id/fields", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { name?: string; type?: string; options?: string[] };
    if (!b.name) throw badRequest("name is required");
    if (b.type && !["text", "number", "date", "single_select"].includes(b.type)) throw badRequest("invalid field type");
    const { rows: pr } = await pool.query("SELECT id FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!pr.length) throw notFound("project not found");
    const { rows } = await pool.query(
      "INSERT INTO project_fields (project_id, name, type, options) VALUES ($1,$2,$3,$4) RETURNING *",
      [p.id, b.name, b.type || "text", JSON.stringify(b.options || [])],
    );
    return { field: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/projects/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rowCount } = await pool.query("DELETE FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rowCount) throw notFound("project not found");
    void repo;
    return { ok: true };
  });
}
