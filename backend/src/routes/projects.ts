/**
 * SB Git — Projects: board + table views, custom fields, items
 * (issue / PR / draft), filter/sort (collab agent).
 *
 * Tiga level, seperti GitHub:
 *  - level repo:  /api/v1/repos/:owner/:repo/projects... (sudah ada)
 *  - level org:   /api/v1/orgs/:slug/projects... (ronde 6, P1-B)
 *    Proyek org memakai kolom projects.org_id (ada sejak migrasi 002)
 *    dengan repo_id NULL, dan bisa mengumpulkan issue/PR dari repo
 *    mana pun di organisasi itu. Proyek repo yang sudah ada tidak
 *    diubah perilakunya — handler repo + org berbagi helper di bawah.
 *  - level user:  /api/v1/user/projects... dan
 *    /api/v1/users/:username/projects... (Tim SB Git Parity, J-3)
 *    Proyek user memakai kolom projects.owner_id (ada sejak 002)
 *    dengan repo_id NULL dan org_id NULL. Profil SB Git selalu publik
 *    (tidak ada konsep profil privat), jadi daftar + detail proyek user
 *    bisa dibaca siapa pun seperti profilnya; yang menulis hanya pemilik.
 * Automation (J-4) tinggal di backend/src/projects-automation.ts dan
 * diekspos lewat /api/v1/projects/:id/rules... untuk ketiga level.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, forbidden, requireAuth, requireRepoRead, requireRepoRole,
  logActivity, auditLog, resolveRepo, type RepoRow,
} from "../collab-shared";
import {
  applyRulesOnLoad, applyRulesToItem, autoAddRepoInScope, createProjectRule,
  deleteProjectRule, listProjectRules, resolveAutoAddRepo, runProjectRules,
  updateProjectRule, validateRuleConfig, type RuleType,
} from "../projects-automation";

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
  // J-4 (a): board dimuat → jalankan aturan otomatis yang aktif
  // (best-effort; tidak ada aturan = tidak ada query tulis).
  await applyRulesOnLoad(projectId);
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

// -------------------------------------------------------- user level (J-3) ---
/** Muat proyek user berdasarkan username + id (publik, seperti profil). */
async function loadUserProject(username: string, id: string): Promise<{ userId: string; project: ProjectRow }> {
  const { rows: urows } = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [username]);
  if (!urows.length) throw notFound(`user not found: ${username}`);
  const { rows } = await pool.query(
    "SELECT * FROM projects WHERE id=$1 AND owner_id=$2 AND repo_id IS NULL AND org_id IS NULL",
    [id, urows[0].id],
  );
  if (!rows.length) throw notFound("project not found");
  return { userId: urows[0].id as string, project: rows[0] as ProjectRow };
}

/** Muat proyek user milik pemanggil (untuk tulis); 403 bila bukan miliknya. */
async function requireOwnUserProject(req: import("fastify").FastifyRequest, id: string) {
  const user = await requireAuth(req);
  const { rows } = await pool.query(
    "SELECT * FROM projects WHERE id=$1 AND owner_id=$2 AND repo_id IS NULL AND org_id IS NULL",
    [id, user.id],
  );
  if (!rows.length) throw notFound("project not found");
  return { user, project: rows[0] as ProjectRow };
}

// ------------------------------------------------- rules scope (J-4, semua level) ---
async function loadProjectRow(id: string): Promise<ProjectRow> {
  const { rows } = await pool.query("SELECT * FROM projects WHERE id=$1", [id]);
  if (!rows.length) throw notFound("project not found");
  return rows[0] as ProjectRow;
}

/** Izin baca aturan proyek, mengikuti level proyek (repo/org/user). */
async function requireProjectRead(req: import("fastify").FastifyRequest, project: ProjectRow): Promise<void> {
  if (project.repo_id) {
    const { rows } = await pool.query(
      `SELECT r.*, COALESCE(u.username, o.slug) AS owner_name FROM repos r
         LEFT JOIN users u ON u.id=r.owner_id AND r.org_id IS NULL
         LEFT JOIN orgs o ON o.id=r.org_id WHERE r.id=$1`,
      [project.repo_id],
    );
    if (!rows.length) throw notFound("project not found");
    await requireRepoRead(req, rows[0].owner_name as string, rows[0].name as string);
    return;
  }
  if (project.org_id) {
    const { rows } = await pool.query("SELECT slug FROM orgs WHERE id=$1", [project.org_id]);
    if (!rows.length) throw notFound("project not found");
    await requireOrgMember(req, rows[0].slug as string);
    return;
  }
  // Proyek user: publik seperti profil pemiliknya — baca bebas.
}

/** Izin tulis aturan proyek, mengikuti level proyek (repo/org/user). */
async function requireProjectWrite(req: import("fastify").FastifyRequest, project: ProjectRow): Promise<void> {
  if (project.repo_id) {
    const { rows } = await pool.query(
      `SELECT r.*, COALESCE(u.username, o.slug) AS owner_name FROM repos r
         LEFT JOIN users u ON u.id=r.owner_id AND r.org_id IS NULL
         LEFT JOIN orgs o ON o.id=r.org_id WHERE r.id=$1`,
      [project.repo_id],
    );
    if (!rows.length) throw notFound("project not found");
    await requireRepoRole(req, rows[0].owner_name as string, rows[0].name as string, "Write");
    return;
  }
  if (project.org_id) {
    const { rows } = await pool.query("SELECT slug FROM orgs WHERE id=$1", [project.org_id]);
    if (!rows.length) throw notFound("project not found");
    await requireOrgMember(req, rows[0].slug as string);
    return;
  }
  const user = await requireAuth(req);
  if (project.owner_id !== user.id) throw forbidden("only the project owner can manage this project");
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
    // J-4 (c): aturan label/closed/merged langsung diterapkan ke item baru.
    await applyRulesToItem(rows[0].id, item.id);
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
    // J-4 (c): aturan label/closed/merged langsung diterapkan ke item baru.
    await applyRulesToItem(project.id, item.id);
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

  // ---------------------------------------------------------- user level ---
  // GitHub parity (J-3): pengguna punya Projects sendiri, seperti org —
  // board + table + custom field, mengumpulkan issue/PR dari repo mana
  // pun yang bisa dibaca pemiliknya. Profil SB Git selalu publik, jadi
  // daftar + detail proyek user bisa dibaca siapa pun (anon sekalipun);
  // membuat/mengubah/menghapus hanya pemilik proyek.
  app.get("/api/v1/users/:username/projects", async (req) => {
    const p = req.params as { username: string };
    const { rows: urows } = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [p.username]);
    if (!urows.length) throw notFound(`user not found: ${p.username}`);
    const { rows } = await pool.query(
      `SELECT pr.*, (SELECT count(*)::int FROM project_items i WHERE i.project_id=pr.id) AS items_count
         FROM projects pr WHERE pr.owner_id=$1 AND pr.repo_id IS NULL AND pr.org_id IS NULL ORDER BY pr.created_at`,
      [urows[0].id],
    );
    return { projects: rows };
  });

  app.get("/api/v1/users/:username/projects/:id", async (req) => {
    const p = req.params as { username: string; id: string };
    const { project } = await loadUserProject(p.username, p.id);
    const q = req.query as { view?: string; status?: string; sort?: string };
    return projectDetail(project.id, q);
  });

  app.get("/api/v1/users/:username/projects/:id/items", async (req) => {
    const p = req.params as { username: string; id: string };
    const { project } = await loadUserProject(p.username, p.id);
    const d = await projectDetail(project.id, { view: "table" });
    return { items: (d as { items?: unknown[] }).items ?? [] };
  });

  app.get("/api/v1/user/projects", async (req) => {
    const user = await requireAuth(req);
    const { rows } = await pool.query(
      `SELECT pr.*, (SELECT count(*)::int FROM project_items i WHERE i.project_id=pr.id) AS items_count
         FROM projects pr WHERE pr.owner_id=$1 AND pr.repo_id IS NULL AND pr.org_id IS NULL ORDER BY pr.created_at`,
      [user.id],
    );
    return { projects: rows };
  });

  app.post("/api/v1/user/projects", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { title?: string; description?: string };
    if (!b.title) throw badRequest("title is required");
    const { rows } = await pool.query(
      "INSERT INTO projects (owner_id, title, description) VALUES ($1,$2,$3) RETURNING *",
      [user.id, b.title, b.description || ""],
    );
    await createDefaultStatusField(rows[0].id);
    await auditLog(user.id, "user.project.create", "project", rows[0].id, { title: b.title }, null, null);
    return { project: rows[0] };
  });

  app.get("/api/v1/user/projects/:id", async (req) => {
    const p = req.params as { id: string };
    const { project } = await requireOwnUserProject(req, p.id);
    const q = req.query as { view?: string; status?: string; sort?: string };
    return projectDetail(project.id, q);
  });

  app.get("/api/v1/user/projects/:id/items", async (req) => {
    const p = req.params as { id: string };
    const { project } = await requireOwnUserProject(req, p.id);
    const d = await projectDetail(project.id, { view: "table" });
    return { items: (d as { items?: unknown[] }).items ?? [] };
  });

  app.post("/api/v1/user/projects/:id/items", async (req) => {
    const p = req.params as { id: string };
    const { user, project } = await requireOwnUserProject(req, p.id);
    const b = (req.body || {}) as { type?: string; number?: number; title?: string; status?: string; repo?: string };
    const item = await addProjectItem(project, b, async (ref) => {
      // Proyek user mengumpulkan issue/PR dari repo mana pun yang bisa
      // dibaca pemiliknya (publik, milik sendiri, atau kolaborator).
      if (!ref || typeof ref !== "string" || !ref.includes("/")) {
        throw badRequest("repo is required for a user project item (owner/name)");
      }
      const [owner, name] = ref.split("/", 2);
      const { repo } = await requireRepoRead(req, owner, name);
      return repo;
    });
    // J-4 (c): aturan label/closed/merged langsung diterapkan ke item baru.
    await applyRulesToItem(project.id, item.id);
    await auditLog(user.id, "user.project.item.add", "project", project.id, { item_id: item.id }, null, null);
    return { item };
  });

  app.patch("/api/v1/user/projects/:id/items/:item", async (req) => {
    const p = req.params as { id: string; item: string };
    await requireOwnUserProject(req, p.id);
    const b = (req.body || {}) as { status?: string; column?: string; title?: string; field_values?: Record<string, unknown>; position?: number };
    return { item: await updateProjectItem(p.id, p.item, b) };
  });

  app.delete("/api/v1/user/projects/:id/items/:item", async (req) => {
    const p = req.params as { id: string; item: string };
    await requireOwnUserProject(req, p.id);
    const { rowCount } = await pool.query("DELETE FROM project_items WHERE id=$1 AND project_id=$2", [p.item, p.id]);
    if (!rowCount) throw notFound("project item not found");
    return { ok: true };
  });

  app.post("/api/v1/user/projects/:id/fields", async (req) => {
    const p = req.params as { id: string };
    await requireOwnUserProject(req, p.id);
    const b = (req.body || {}) as { name?: string; type?: string; options?: string[] };
    if (!b.name) throw badRequest("name is required");
    if (b.type && !["text", "number", "date", "single_select"].includes(b.type)) throw badRequest("invalid field type");
    const { rows } = await pool.query(
      "INSERT INTO project_fields (project_id, name, type, options) VALUES ($1,$2,$3,$4) RETURNING *",
      [p.id, b.name, b.type || "text", JSON.stringify(b.options || [])],
    );
    return { field: rows[0] };
  });

  app.delete("/api/v1/user/projects/:id", async (req) => {
    const p = req.params as { id: string };
    const { user, project } = await requireOwnUserProject(req, p.id);
    const { rowCount } = await pool.query(
      "DELETE FROM projects WHERE id=$1 AND owner_id=$2 AND repo_id IS NULL AND org_id IS NULL",
      [project.id, user.id],
    );
    if (!rowCount) throw notFound("project not found");
    await auditLog(user.id, "user.project.delete", "project", project.id, { title: project.title }, null, null);
    return { ok: true };
  });

  // ------------------------------------------------- automation rules (J-4) ---
  // Satu namespace /api/v1/projects/:id/rules untuk ketiga level proyek
  // (repo/org/user) — izin baca/tulis mengikuti level proyeknya.
  app.get("/api/v1/projects/:id/rules", async (req) => {
    const p = req.params as { id: string };
    const project = await loadProjectRow(p.id);
    await requireProjectRead(req, project);
    return { rules: await listProjectRules(project.id) };
  });

  app.post("/api/v1/projects/:id/rules", async (req) => {
    const p = req.params as { id: string };
    const project = await loadProjectRow(p.id);
    await requireProjectWrite(req, project);
    const b = (req.body || {}) as { type?: string; config?: Record<string, unknown> };
    if (!b.type) throw badRequest("type is required");
    const config = b.config || {};
    validateRuleConfig(b.type, config);
    if (b.type === "auto_add") {
      const repo = await resolveAutoAddRepo(config.repo);
      if (!(await autoAddRepoInScope(project, repo))) {
        throw badRequest(`repository ${String(config.repo)} is out of scope for this project`);
      }
    }
    return { rule: await createProjectRule(project.id, b.type as RuleType, config) };
  });

  app.patch("/api/v1/projects/:id/rules/:ruleId", async (req) => {
    const p = req.params as { id: string; ruleId: string };
    const project = await loadProjectRow(p.id);
    await requireProjectWrite(req, project);
    const b = (req.body || {}) as { enabled?: boolean };
    if (typeof b.enabled !== "boolean") throw badRequest("enabled (boolean) is required");
    return { rule: await updateProjectRule(project.id, p.ruleId, { enabled: b.enabled }) };
  });

  app.delete("/api/v1/projects/:id/rules/:ruleId", async (req) => {
    const p = req.params as { id: string; ruleId: string };
    const project = await loadProjectRow(p.id);
    await requireProjectWrite(req, project);
    await deleteProjectRule(project.id, p.ruleId);
    return { ok: true };
  });

  app.post("/api/v1/projects/:id/rules/run", async (req) => {
    const p = req.params as { id: string };
    const project = await loadProjectRow(p.id);
    await requireProjectWrite(req, project);
    return runProjectRules(project.id);
  });
}
