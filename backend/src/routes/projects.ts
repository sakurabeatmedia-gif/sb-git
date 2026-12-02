/**
 * SB Git — Projects: board + table views, custom fields, items
 * (issue / PR / draft), filter/sort (collab agent).
 *
 * Dua level, seperti GitHub:
 *  - level repo:  /api/v1/repos/:owner/:repo/projects... (sudah ada)
 *  - level org:   /api/v1/orgs/:slug/projects... (ronde 6, P1-B)
 *    Proyek org memakai kolom projects.org_id (ada sejak migrasi 002)
 *    dengan repo_id NULL, dan bisa mengumpulkan issue/PR dari repo
 *    mana pun di organisasi itu. Proyek repo yang sudah ada tidak
 *    diubah perilakunya — handler repo + org berbagi helper di bawah.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, forbidden, requireAuth, requireRepoRead, requireRepoRole,
  logActivity, auditLog, resolveRepo, type RepoRow,
} from "../collab-shared";

const STATUSES = ["Todo", "In Progress", "Done"];

async function createDefaultStatusField(projectId: string): Promise<void> {
  // Default Status field, like GitHub's built-in Status column.
  await pool.query(
    "INSERT INTO project_fields (project_id, name, type, options) VALUES ($1,'Status','single_select',$2)",
    [projectId, JSON.stringify(STATUSES)],
  );
}

interface ProjectRow {
  id: string;
  repo_id: string | null;
  org_id: string | null;
  owner_id: string | null;
  title: string;
  description: string;
}

async function projectDetail(projectId: string, q: { view?: string; status?: string; sort?: string }) {
  const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1", [projectId]);
  if (!rows.length) throw notFound("project not found");
  const project = rows[0] as ProjectRow;
  const fields = await pool.query("SELECT * FROM project_fields WHERE project_id=$1 ORDER BY created_at", [projectId]);
  const where = ["i.project_id = $1"];
  const args: unknown[] = [projectId];
  if (q.status) { where.push(`i.status = $${args.length + 1}`); args.push(q.status); }
  const sort = q.sort === "created-asc" ? "i.created_at ASC" : q.sort === "title" ? "i.title ASC" : "i.position ASC, i.created_at ASC";
  const items = await pool.query(
    `SELECT i.*,
            iss.number AS issue_number, iss.title AS issue_title, iss.state AS issue_state,
            COALESCE(iu.username, io.slug) AS issue_repo_owner, ir.name AS issue_repo_name,
            pr.number AS pr_number, pr.title AS pr_title, pr.state AS pr_state,
            COALESCE(pu.username, po.slug) AS pr_repo_owner, prr.name AS pr_repo_name
       FROM project_items i
       LEFT JOIN issues iss ON iss.id=i.issue_id
       LEFT JOIN repos ir ON ir.id=iss.repo_id
       LEFT JOIN users iu ON iu.id=ir.owner_id AND ir.org_id IS NULL
       LEFT JOIN orgs io ON io.id=ir.org_id
       LEFT JOIN prs pr ON pr.id=i.pr_id
       LEFT JOIN repos prr ON prr.id=pr.repo_id
       LEFT JOIN users pu ON pu.id=prr.owner_id AND prr.org_id IS NULL
       LEFT JOIN orgs po ON po.id=prr.org_id
      WHERE ${where.join(" AND ")} ORDER BY ${sort}`,
    args,
  );
  if ((q.view || "board") === "board") {
    const board: Record<string, unknown[]> = {};
    for (const it of items.rows) {
      (board[it.status] ||= []).push(it);
    }
    return { project, fields: fields.rows, view: "board", board };
  }
  return { project, fields: fields.rows, view: "table", items: items.rows };
}

/**
 * Tambah item ke proyek. Untuk proyek repo, issue/PR harus dari repo
 * itu (repoId tetap). Untuk proyek org, pemanggil menyertakan repo
 * "owner/name" dan resolver memastikan repo itu milik org tersebut.
 */
async function addProjectItem(
  project: ProjectRow,
  b: { type?: string; number?: number; title?: string; status?: string; repo?: string },
  resolveItemRepo: (ref: string | undefined) => Promise<RepoRow>,
) {
  let issueId: string | null = null;
  let prId: string | null = null;
  let title = b.title || "";
  const itemType = b.type || "draft";
  if (itemType === "issue") {
    if (!b.number) throw badRequest("number is required for an issue item");
    const itemRepo = await resolveItemRepo(b.repo);
    const iss = await pool.query("SELECT id, title FROM issues WHERE repo_id=$1 AND number=$2", [itemRepo.id, b.number]);
    if (!iss.rows.length) throw notFound("issue not found");
    const dup = await pool.query("SELECT 1 FROM project_items WHERE project_id=$1 AND issue_id=$2", [project.id, iss.rows[0].id]);
    if (dup.rows.length) throw badRequest("issue is already in this project");
    issueId = iss.rows[0].id; title = iss.rows[0].title;
  } else if (itemType === "pr") {
    if (!b.number) throw badRequest("number is required for a pr item");
    const itemRepo = await resolveItemRepo(b.repo);
    const pr = await pool.query("SELECT id, title FROM prs WHERE repo_id=$1 AND number=$2", [itemRepo.id, b.number]);
    if (!pr.rows.length) throw notFound("pull request not found");
    const dup = await pool.query("SELECT 1 FROM project_items WHERE project_id=$1 AND pr_id=$2", [project.id, pr.rows[0].id]);
    if (dup.rows.length) throw badRequest("pull request is already in this project");
    prId = pr.rows[0].id; title = pr.rows[0].title;
  } else if (itemType !== "draft") {
    throw badRequest("type must be issue, pr or draft");
  } else if (!title) {
    throw badRequest("title is required for a draft item");
  }
  const pos = await pool.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM project_items WHERE project_id=$1", [project.id]);
  const { rows: it } = await pool.query(
    `INSERT INTO project_items (project_id, item_type, issue_id, pr_id, title, status, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [project.id, itemType, issueId, prId, title, b.status || "Todo", Number(pos.rows[0].n)],
  );
  return it[0];
}

async function updateProjectItem(projectId: string, itemId: string, b: { status?: string; column?: string; title?: string; field_values?: Record<string, unknown>; position?: number }) {
  const status = b.status || b.column;
  const { rows } = await pool.query(
    `UPDATE project_items SET status=COALESCE($2,status), title=COALESCE($3,title),
       field_values=COALESCE($4,field_values), position=COALESCE($5,position)
     WHERE id=$1 AND project_id=$6 RETURNING *`,
    [itemId, status || null, b.title || null, b.field_values ? JSON.stringify(b.field_values) : null, b.position ?? null, projectId],
  );
  if (!rows.length) throw notFound("project item not found");
  return rows[0];
}

/** Anggota org (duplikat kecil dari routes/orgs.ts — helper itu tidak diekspor). */
async function requireOrgMember(req: import("fastify").FastifyRequest, slug: string, needOwner = false) {
  const user = await requireAuth(req);
  const { rows } = await pool.query("SELECT * FROM orgs WHERE lower(slug)=lower($1)", [slug]);
  if (!rows.length) throw notFound(`organisation not found: ${slug}`);
  const org = rows[0];
  const mem = await pool.query("SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2", [org.id, user.id]);
  if (!mem.rows.length) throw forbidden("you are not a member of this organisation");
  if (needOwner && mem.rows[0].role !== "owner") throw forbidden("only organisation owners can do this");
  return { org, user, role: mem.rows[0].role as string };
}

async function loadOrgProject(slug: string, id: string): Promise<{ org: Record<string, unknown>; project: ProjectRow }> {
  // Dipanggil sesudah requireOrgMember oleh handler — di sini hanya
  // memuat baris proyek dan memastikan proyek itu milik org ini.
  const { rows: orgRows } = await pool.query("SELECT * FROM orgs WHERE lower(slug)=lower($1)", [slug]);
  if (!orgRows.length) throw notFound(`organisation not found: ${slug}`);
  const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND org_id=$2", [id, orgRows[0].id]);
  if (!rows.length) throw notFound("project not found");
  return { org: orgRows[0], project: rows[0] as ProjectRow };
}

export function registerProjectRoutes(app: FastifyInstance): void {
  // ---------------------------------------------------------- repo level ---
  app.get("/api/v1/repos/:owner/:repo/projects", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT pr.*, (SELECT count(*)::int FROM project_items i WHERE i.project_id=pr.id) AS items_count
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
    await createDefaultStatusField(rows[0].id);
    await logActivity(repo.id, user.id, "project_created", `Project ${b.title} created`, { project_id: rows[0].id });
    return { project: rows[0] };
  });

  app.get("/api/v1/repos/:owner/:repo/projects/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { view?: string; status?: string; sort?: string };
    const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    return projectDetail(p.id, q);
  });

  // GET items (dipakai dashboard ProjectBoard): daftar datar item proyek.
  app.get("/api/v1/repos/:owner/:repo/projects/:id/items", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    const d = await projectDetail(p.id, { view: "table" });
    return { items: (d as { items?: unknown[] }).items ?? [] };
  });

  app.post("/api/v1/repos/:owner/:repo/projects/:id/items", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { type?: string; number?: number; title?: string; status?: string };
    const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    const item = await addProjectItem(rows[0] as ProjectRow, b, async () => repo);
    await logActivity(repo.id, user.id, "project_item_added", `Item added to project ${rows[0].title}`, { project_id: p.id });
    return { item };
  });

  app.patch("/api/v1/repos/:owner/:repo/projects/:id/items/:item", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; item: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { status?: string; column?: string; title?: string; field_values?: Record<string, unknown>; position?: number };
    const { rows } = await pool.query("SELECT id FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
    void repo;
    return { item: await updateProjectItem(p.id, p.item, b) };
  });

  app.delete("/api/v1/repos/:owner/:repo/projects/:id/items/:item", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; item: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT id FROM projects WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("project not found");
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

  // ----------------------------------------------------------- org level ---
  // GitHub parity (P-1): organisasi punya board Projects sendiri yang
  // mengumpulkan issue/PR dari repo-repo anggotanya. Anggota org bisa
  // membaca + menambah item; membuat proyek butuh keanggotaan, menghapus
  // proyek butuh peran owner org.
  app.get("/api/v1/orgs/:slug/projects", async (req) => {
    const p = req.params as { slug: string };
    const { org } = await requireOrgMember(req, p.slug);
    const { rows } = await pool.query(
      `SELECT pr.*, (SELECT count(*)::int FROM project_items i WHERE i.project_id=pr.id) AS items_count
         FROM projects pr WHERE pr.org_id=$1 ORDER BY pr.created_at`,
      [org.id],
    );
    return { projects: rows };
  });

  app.post("/api/v1/orgs/:slug/projects", async (req) => {
    const p = req.params as { slug: string };
    const { org, user } = await requireOrgMember(req, p.slug);
    const b = (req.body || {}) as { title?: string; description?: string };
    if (!b.title) throw badRequest("title is required");
    const { rows } = await pool.query(
      "INSERT INTO projects (org_id, owner_id, title, description) VALUES ($1,$2,$3,$4) RETURNING *",
      [org.id, user.id, b.title, b.description || ""],
    );
    await createDefaultStatusField(rows[0].id);
    await auditLog(user.id, "org.project.create", "project", rows[0].id, { title: b.title }, org.id, null);
    return { project: rows[0] };
  });

  app.get("/api/v1/orgs/:slug/projects/:id", async (req) => {
    const p = req.params as { slug: string; id: string };
    await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const q = req.query as { view?: string; status?: string; sort?: string };
    return projectDetail(project.id, q);
  });

  app.get("/api/v1/orgs/:slug/projects/:id/items", async (req) => {
    const p = req.params as { slug: string; id: string };
    await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const d = await projectDetail(project.id, { view: "table" });
    return { items: (d as { items?: unknown[] }).items ?? [] };
  });

  app.post("/api/v1/orgs/:slug/projects/:id/items", async (req) => {
    const p = req.params as { slug: string; id: string };
    const { org, user } = await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const b = (req.body || {}) as { type?: string; number?: number; title?: string; status?: string; repo?: string };
    const item = await addProjectItem(project, b, async (ref) => {
      if (!ref || typeof ref !== "string" || !ref.includes("/")) {
        throw badRequest("repo is required for an org project item (owner/name)");
      }
      const [owner, name] = ref.split("/", 2);
      const itemRepo = await resolveRepo(owner, name);
      if (!itemRepo || itemRepo.org_id !== org.id) {
        throw badRequest(`repository ${ref} is not part of organisation ${org.slug}`);
      }
      return itemRepo;
    });
    await auditLog(user.id, "org.project.item.add", "project", project.id, { item_id: item.id }, org.id, null);
    return { item };
  });

  app.patch("/api/v1/orgs/:slug/projects/:id/items/:item", async (req) => {
    const p = req.params as { slug: string; id: string; item: string };
    await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const b = (req.body || {}) as { status?: string; column?: string; title?: string; field_values?: Record<string, unknown>; position?: number };
    return { item: await updateProjectItem(project.id, p.item, b) };
  });

  app.delete("/api/v1/orgs/:slug/projects/:id/items/:item", async (req) => {
    const p = req.params as { slug: string; id: string; item: string };
    await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const { rowCount } = await pool.query("DELETE FROM project_items WHERE id=$1 AND project_id=$2", [p.item, project.id]);
    if (!rowCount) throw notFound("project item not found");
    return { ok: true };
  });

  app.post("/api/v1/orgs/:slug/projects/:id/fields", async (req) => {
    const p = req.params as { slug: string; id: string };
    await requireOrgMember(req, p.slug);
    const { project } = await loadOrgProject(p.slug, p.id);
    const b = (req.body || {}) as { name?: string; type?: string; options?: string[] };
    if (!b.name) throw badRequest("name is required");
    if (b.type && !["text", "number", "date", "single_select"].includes(b.type)) throw badRequest("invalid field type");
    const { rows } = await pool.query(
      "INSERT INTO project_fields (project_id, name, type, options) VALUES ($1,$2,$3,$4) RETURNING *",
      [project.id, b.name, b.type || "text", JSON.stringify(b.options || [])],
    );
    return { field: rows[0] };
  });

  app.delete("/api/v1/orgs/:slug/projects/:id", async (req) => {
    const p = req.params as { slug: string; id: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const { project } = await loadOrgProject(p.slug, p.id);
    const { rowCount } = await pool.query("DELETE FROM projects WHERE id=$1 AND org_id=$2", [project.id, org.id]);
    if (!rowCount) throw notFound("project not found");
    await auditLog(user.id, "org.project.delete", "project", project.id, { title: project.title }, org.id, null);
    return { ok: true };
  });
}
