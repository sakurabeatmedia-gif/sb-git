/**
 * SB Git — Organisations + Teams (collab agent).
 * Org repos are repos with org_id set; team permissions flow through
 * team_repos and are enforced by roleFor() in collab-shared.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  GITIGNORE_TEMPLATES,
  LICENSE_TEXTS,
  createBareRepo,
  initialCommit,
} from "../git";
import {
  badRequest, forbidden, notFound, requireAuth, optionalAuth, getUserByUsername,
  auditLog, notify, authorEmailForUser,
} from "../collab-shared";

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Jumlah owner org saat ini (TINGGI-1, ronde 4). */
async function countOwners(orgId: string): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM org_members WHERE org_id=$1 AND role='owner'",
    [orgId],
  );
  return rows[0].n as number;
}

/** Peran org target saat ini, atau null bila bukan anggota. */
async function orgMemberRole(orgId: string, userId: string): Promise<string | null> {
  const { rows } = await pool.query(
    "SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2",
    [orgId, userId],
  );
  return rows.length ? (rows[0].role as string) : null;
}

/**
 * Menolak bila target adalah owner TERAKHIR org (TINGGI-1, ronde 4):
 * org tidak boleh kehabisan owner — hapus atau demote owner terakhir
 * ditolak, pemilik harus mempromosikan anggota lain dulu.
 */
async function assertNotLastOwner(orgId: string, targetUserId: string): Promise<void> {
  if ((await orgMemberRole(orgId, targetUserId)) !== "owner") return;
  if ((await countOwners(orgId)) <= 1) {
    throw badRequest("cannot remove or demote the last owner of this organisation — promote another member to owner first");
  }
}

/**
 * Pencabutan akses saat anggota keluar/dikeluarkan dari org (KRITIS-2,
 * ronde 4): hapus team_members di semua tim org ini — tanpa ini mantan
 * anggota tetap punya akses repo via tim — plus collaborator grants
 * eksplisit di repo org ini (perilaku ronde 3 yang dipertahankan).
 */
async function revokeOrgAccess(orgId: string, userId: string): Promise<{ teams: number; collaborators: number }> {
  const teams = await pool.query(
    "DELETE FROM team_members WHERE user_id=$2 AND team_id IN (SELECT id FROM teams WHERE org_id=$1)",
    [orgId, userId],
  );
  const collabs = await pool.query(
    `DELETE FROM collaborators c USING repos r
      WHERE c.repo_id = r.id AND r.org_id = $1 AND c.user_id = $2`,
    [orgId, userId],
  );
  return { teams: teams.rowCount ?? 0, collaborators: collabs.rowCount ?? 0 };
}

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

export function registerOrgRoutes(app: FastifyInstance): void {
  /**
   * Org tempat pengguna login menjadi anggota, beserta perannya
   * (ronde 5: dropdown Owner di form #/new — hanya org dengan peran
   * owner yang bisa dipakai membuat repo, lihat requireOrgMember).
   */
  app.get("/api/v1/user/orgs", async (req) => {
    const user = await requireAuth(req);
    const { rows } = await pool.query(
      `SELECT o.slug, o.name, m.role AS role
       FROM org_members m JOIN orgs o ON o.id = m.org_id
       WHERE m.user_id = $1 ORDER BY o.slug`,
      [user.id],
    );
    return { orgs: rows };
  });

  app.post("/api/v1/orgs", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { slug?: string; name?: string; description?: string };
    if (!b.slug || !SLUG_RE.test(b.slug)) throw badRequest("slug must be lowercase letters, digits and hyphens");
    if (!b.name) throw badRequest("name is required");
    // TINGGI-3 (ronde 4): namespace tunggal user-vs-org — slug org tidak
    // boleh sama dengan username yang sudah ada (cek sebaliknya ada di
    // signup; trigger check_namespace_collision di migrasi 008 adalah
    // backstop DB bila ada jalur tulis lain).
    const clash = await pool.query("SELECT 1 FROM users WHERE lower(username)=lower($1)", [b.slug]);
    if (clash.rows.length) throw badRequest(`organisation slug is already taken as a username: ${b.slug}`);
    try {
      const { rows } = await pool.query(
        "INSERT INTO orgs (slug, name, description, created_by) VALUES ($1,$2,$3,$4) RETURNING *",
        [b.slug, b.name, b.description || "", user.id],
      );
      await pool.query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'owner')", [rows[0].id, user.id]);
      await auditLog(user.id, "org.create", "org", rows[0].id, { slug: b.slug }, rows[0].id, null);
      return { org: rows[0] };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw badRequest(`organisation slug already taken: ${b.slug}`);
      throw err;
    }
  });

  app.get("/api/v1/orgs/:slug", async (req) => {
    const p = req.params as { slug: string };
    const { rows } = await pool.query("SELECT * FROM orgs WHERE lower(slug)=lower($1)", [p.slug]);
    if (!rows.length) throw notFound("organisation not found");
    // Org profile is public, but the repo list is not: anonymous and
    // non-member viewers only see the org's public repos. Members see
    // the org's private repos too.
    const viewer = await optionalAuth(req);
    let isMember = false;
    if (viewer) {
      const mem = await pool.query("SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2", [rows[0].id, viewer.id]);
      isMember = mem.rows.length > 0;
    }
    // Members list shows username + role only — never email (email is
    // only visible to the user themselves, see GET /members below).
    // SEDANG-1 (ronde 4): profil org publik hanya menampilkan anggota
    // yang memilih keanggotaan PUBLIK (org_members.public, default
    // privat seperti GitHub). Anggota org sendiri tetap melihat semua
    // anggota; anon / non-anggota hanya melihat anggota publik.
    const members = await pool.query(
      isMember
        ? `SELECT m.role, m.public, u.username FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 ORDER BY u.username`
        : `SELECT m.role, m.public, u.username FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.public=TRUE ORDER BY u.username`,
      [rows[0].id],
    );
    const repos = await pool.query(
      isMember
        ? "SELECT id, name, description, visibility, created_at FROM repos WHERE org_id=$1 ORDER BY name"
        : "SELECT id, name, description, visibility, created_at FROM repos WHERE org_id=$1 AND visibility='public' ORDER BY name",
      [rows[0].id],
    );
    // Item 10 (ronde 4): peran viewer di org ini untuk UI.
    const { viewerOrgRoleFor } = await import("../collab-shared");
    const viewer_role = await viewerOrgRoleFor(viewer ? viewer.id : null, rows[0].id);
    return { org: rows[0], members: members.rows, repos: repos.rows, viewer_role };
  });

  app.patch("/api/v1/orgs/:slug", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    const b = (req.body || {}) as { name?: string; description?: string };
    const { rows } = await pool.query(
      "UPDATE orgs SET name=COALESCE($2,name), description=COALESCE($3,description) WHERE id=$1 RETURNING *",
      [org.id, b.name || null, b.description ?? null],
    );
    await auditLog(user.id, "org.update", "org", org.id, { name: b.name }, org.id, null);
    return { org: rows[0] };
  });

  app.delete("/api/v1/orgs/:slug", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    // Refuse while repos remain: repos.org_id is ON DELETE SET NULL, so
    // deleting the org would silently orphan its repos as personal repos
    // of their creators. The caller must transfer or delete them first.
    // (Members, teams, projects and audit rows cascade with the org.)
    const repos = await pool.query("SELECT count(*)::int AS n FROM repos WHERE org_id=$1", [org.id]);
    const n = repos.rows[0].n as number;
    if (n > 0) {
      throw badRequest(`organisation still has ${n} repositor${n === 1 ? "y" : "ies"} — transfer or delete them first`);
    }
    await pool.query("DELETE FROM orgs WHERE id=$1", [org.id]);
    // Audit AFTER the delete with org_id NULL: the audit row references
    // the org, so logging it before would cascade-delete the record.
    await auditLog(user.id, "org.delete", "org", org.id, { slug: org.slug }, null, null);
    return { ok: true };
  });

  app.post("/api/v1/orgs/:slug/repos", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    const b = (req.body || {}) as {
      name?: string; description?: string; visibility?: string;
      init_readme?: boolean; gitignore?: string; license?: string;
    };
    const { isValidRepoName } = await import("../util");
    const { createBareRepo } = await import("../git");
    if (!b.name || !isValidRepoName(b.name)) throw badRequest("invalid repo name");
    if (b.visibility && !["public", "private"].includes(b.visibility)) throw badRequest("visibility must be public or private");
    const dup = await pool.query("SELECT 1 FROM repos WHERE org_id=$1 AND lower(name)=lower($2)", [org.id, b.name]);
    if (dup.rows.length) throw badRequest(`repository already exists in this org: ${b.name}`);
    const barePath = await createBareRepo(org.slug, b.name, true);
    const { rows } = await pool.query(
      `INSERT INTO repos (owner_id, org_id, owner_type, name, description, visibility)
       VALUES ($1,$2,'org',$3,$4,$5) RETURNING id, name, description, visibility, default_branch`,
      [user.id, org.id, b.name, b.description || "", b.visibility || "public"],
    );
    // Ronde 5: samakan dengan pembuatan repo personal — README /
    // .gitignore / lisensi awal bila diminta di form #/new.
    const files: Array<{ path: string; content: string; mode: "create" }> = [];
    if (b.init_readme) {
      files.push({ path: "README.md", content: `# ${b.name}\n\n${b.description || ""}\n`, mode: "create" });
    }
    if (b.gitignore && GITIGNORE_TEMPLATES[b.gitignore]) {
      files.push({ path: ".gitignore", content: GITIGNORE_TEMPLATES[b.gitignore], mode: "create" });
    }
    if (b.license && LICENSE_TEXTS[b.license]) {
      files.push({
        path: "LICENSE",
        content: LICENSE_TEXTS[b.license](String(new Date().getFullYear()), org.slug),
        mode: "create",
      });
    }
    if (files.length) {
      await initialCommit(barePath, files, user.username, await authorEmailForUser(user as { id?: string; username: string; email: string }));
    }
    await auditLog(user.id, "org.repo.create", "repo", rows[0].id, { org: org.slug, name: b.name }, org.id, rows[0].id);
    return { repo: { ...rows[0], owner: org.slug, full_name: `${org.slug}/${b.name}` } };
  });

  app.get("/api/v1/orgs/:slug/members", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug);
    const { rows } = await pool.query(
      `SELECT m.role, m.public, m.created_at, u.id AS user_id, u.username, u.email FROM org_members m JOIN users u ON u.id=m.user_id
        WHERE m.org_id=$1 ORDER BY u.username`, [org.id],
    );
    // A member's email is only visible to that member themselves.
    return {
      members: rows.map((r: { role: string; public: boolean; created_at: string; user_id: string; username: string; email: string }) => ({
        role: r.role,
        public: r.public,
        created_at: r.created_at,
        username: r.username,
        email: r.user_id === user.id ? r.email : null,
      })),
    };
  });

  // Anggota mengatur sendiri apakah keanggotaannya tampil publik di
  // profil org (SEDANG-1, ronde 4 — GitHub: "publicise membership").
  app.patch("/api/v1/orgs/:slug/members/me", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug);
    const b = (req.body || {}) as { public?: boolean };
    if (typeof b.public !== "boolean") throw badRequest("public must be a boolean");
    const { rows } = await pool.query(
      "UPDATE org_members SET public=$3 WHERE org_id=$1 AND user_id=$2 RETURNING role, public",
      [org.id, user.id, b.public],
    );
    if (!rows.length) throw notFound("member not found");
    return { ok: true, username: user.username, role: rows[0].role, public: rows[0].public };
  });

  app.post("/api/v1/orgs/:slug/members", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    const b = (req.body || {}) as { username?: string; role?: string };
    if (!b.username) throw badRequest("username is required");
    if (b.role && !["owner", "member"].includes(b.role)) throw badRequest("role must be owner or member");
    const target = await getUserByUsername(b.username);
    if (!target) throw badRequest(`unknown user: ${b.username}`);
    // TINGGI-1 (ronde 4): demote owner terakhir ditolak — upsert ini
    // juga dipakai untuk demote (role owner -> member; tanpa role pun
    // default-nya "member", jadi penjaga memakai peran efektif).
    if ((b.role || "member") === "member") await assertNotLastOwner(org.id, target.id);
    await pool.query(
      `INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role=EXCLUDED.role`,
      [org.id, target.id, b.role || "member"],
    );
    await notify({ userId: target.id, type: "org", reason: "org_invite", title: `You were added to organisation ${org.slug}`, url: `/api/v1/orgs/${org.slug}`, actorId: user.id });
    await auditLog(user.id, "org.member.add", "org_member", target.id, { org: org.slug, role: b.role || "member" }, org.id, null);
    return { ok: true, username: target.username, role: b.role || "member" };
  });

  // Leave (TINGGI-1, ronde 4): anggota biasa boleh keluar sendiri;
  // owner terakhir tidak boleh (org tidak boleh kehabisan owner).
  // Didaftarkan SEBELUM /members/:username supaya "me" tidak ditangkap
  // sebagai :username (Fastify sebenarnya mengutamakan segmen statis,
  // tapi urutan eksplisit lebih aman dibaca).
  app.delete("/api/v1/orgs/:slug/members/me", async (req) => {
    const p = req.params as { slug: string };
    const { org, user } = await requireOrgMember(req, p.slug);
    await assertNotLastOwner(org.id, user.id);
    const { rowCount } = await pool.query("DELETE FROM org_members WHERE org_id=$1 AND user_id=$2", [org.id, user.id]);
    if (!rowCount) throw notFound("member not found");
    const revoked = await revokeOrgAccess(org.id, user.id);
    await auditLog(user.id, "org.member.leave", "org_member", user.id, { org: org.slug, team_memberships_revoked: revoked.teams, collaborator_grants_revoked: revoked.collaborators }, org.id, null);
    return { ok: true };
  });

  app.delete("/api/v1/orgs/:slug/members/:username", async (req) => {
    const p = req.params as { slug: string; username: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const target = await getUserByUsername(p.username);
    if (!target) throw notFound("user not found");
    // TINGGI-1 (ronde 4): hapus owner terakhir ditolak.
    await assertNotLastOwner(org.id, target.id);
    const { rowCount } = await pool.query("DELETE FROM org_members WHERE org_id=$1 AND user_id=$2", [org.id, target.id]);
    if (!rowCount) throw notFound("member not found");
    // GitHub parity: removing a member from the org also revokes every
    // explicit collaborator grant they hold on this org's repos. Without
    // this, a leftover collaborators row keeps granting access: roleFor
    // falls through to the collaborators table once the org membership
    // is gone, so a removed member with an Admin grant could still read
    // (and write) the org's private repos. The join on repos.org_id
    // scopes the cleanup to this org only — grants on the user's own
    // personal repos (org_id IS NULL) and on other orgs are untouched.
    // Demoting a member (POST upsert with a lower role) does NOT touch
    // collaborator grants; only removal does.
    // KRITIS-2 (ronde 4): pencabutan yang sama untuk team_members —
    // tanpa ini mantan anggota tetap punya akses repo via tim, karena
    // roleFor/orgRoleFor dulu mengecek tim tanpa memverifikasi
    // org_members (kedua helper itu kini juga defensif, dan trigger
    // check_team_member_is_org_member menutupnya di DB).
    const revoked = await revokeOrgAccess(org.id, target.id);
    await auditLog(user.id, "org.member.remove", "org_member", target.id, { org: org.slug, team_memberships_revoked: revoked.teams, collaborator_grants_revoked: revoked.collaborators }, org.id, null);
    return { ok: true };
  });

  app.get("/api/v1/orgs/:slug/audit-log", async (req) => {
    // Audit log is owner-only: ordinary members must not see it.
    const { org } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    const q = req.query as { limit?: string };
    const { rows } = await pool.query(
      `SELECT a.*, u.username AS actor FROM audit_log_collab a LEFT JOIN users u ON u.id=a.actor_id
        WHERE a.org_id=$1 ORDER BY a.created_at DESC LIMIT $2`,
      [org.id, Math.min(Number(q.limit) || 50, 200)],
    );
    return { audit_log: rows };
  });

  // ---- teams ----
  app.get("/api/v1/orgs/:slug/teams", async (req) => {
    const { org, user, role } = await requireOrgMember(req, (req.params as { slug: string }).slug);
    const { rows } = await pool.query(
      `SELECT t.*, (SELECT count(*)::int FROM team_members m WHERE m.team_id=t.id) AS members,
              (SELECT count(*)::int FROM team_repos r WHERE r.team_id=t.id) AS repos
         FROM teams t WHERE t.org_id=$1 ORDER BY t.name`,
      [org.id],
    );
    // Secret teams are only listed for org owners and members of the
    // team itself; other org members see only visible teams.
    if (role === "owner") return { teams: rows };
    const mine = await pool.query("SELECT team_id FROM team_members WHERE user_id=$1", [user.id]);
    const myTeams = new Set(mine.rows.map((r) => r.team_id as string));
    return { teams: rows.filter((t) => t.visibility !== "secret" || myTeams.has(t.id as string)) };
  });

  app.post("/api/v1/orgs/:slug/teams", async (req) => {
    const { org, user } = await requireOrgMember(req, (req.params as { slug: string }).slug, true);
    const b = (req.body || {}) as { name?: string; slug?: string; description?: string; visibility?: string; parent_team_id?: string };
    if (!b.name) throw badRequest("name is required");
    const slug = (b.slug || b.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")) || "team";
    if (!SLUG_RE.test(slug)) throw badRequest("invalid team slug");
    if (b.visibility && !["visible", "secret"].includes(b.visibility)) throw badRequest("visibility must be visible or secret");
    try {
      const { rows } = await pool.query(
        "INSERT INTO teams (org_id, name, slug, description, visibility, parent_team_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
        [org.id, b.name, slug, b.description || "", b.visibility || "visible", b.parent_team_id || null],
      );
      await auditLog(user.id, "team.create", "team", rows[0].id, { org: org.slug, name: b.name }, org.id, null);
      return { team: rows[0] };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw badRequest(`team slug already exists in this org: ${slug}`);
      throw err;
    }
  });

  app.get("/api/v1/orgs/:slug/teams/:team", async (req) => {
    const p = req.params as { slug: string; team: string };
    const { org, user, role } = await requireOrgMember(req, p.slug);
    const { rows } = await pool.query("SELECT * FROM teams WHERE org_id=$1 AND slug=$2", [org.id, p.team]);
    if (!rows.length) throw notFound("team not found");
    // Secret teams (members, repos, permissions) are only visible to
    // org owners and members of the team itself. 404, not 403, so the
    // existence of a secret team is not leaked to other org members.
    if (rows[0].visibility === "secret" && role !== "owner") {
      const tm = await pool.query("SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2", [rows[0].id, user.id]);
      if (!tm.rows.length) throw notFound("team not found");
    }
    const members = await pool.query(
      `SELECT m.role, u.username FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 ORDER BY u.username`,
      [rows[0].id],
    );
    const repos = await pool.query(
      `SELECT tr.permission, r.name, COALESCE(u.username, o.slug) AS owner
         FROM team_repos tr JOIN repos r ON r.id=tr.repo_id
         LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
        WHERE tr.team_id=$1 ORDER BY r.name`,
      [rows[0].id],
    );
    return { team: rows[0], members: members.rows, repos: repos.rows };
  });

  app.post("/api/v1/orgs/:slug/teams/:team/members", async (req) => {
    const p = req.params as { slug: string; team: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const b = (req.body || {}) as { username?: string; role?: string };
    if (!b.username) throw badRequest("username is required");
    const target = await getUserByUsername(b.username);
    if (!target) throw badRequest(`unknown user: ${b.username}`);
    const team = await pool.query("SELECT id FROM teams WHERE org_id=$1 AND slug=$2", [org.id, p.team]);
    if (!team.rows.length) throw notFound("team not found");
    const isMember = await pool.query("SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2", [org.id, target.id]);
    if (!isMember.rows.length) throw badRequest("user is not an organisation member — invite them to the org first");
    await pool.query(
      `INSERT INTO team_members (team_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (team_id, user_id) DO UPDATE SET role=EXCLUDED.role`,
      [team.rows[0].id, target.id, b.role === "maintainer" ? "maintainer" : "member"],
    );
    await auditLog(user.id, "team.member.add", "team_member", target.id, { org: org.slug, team: p.team }, org.id, null);
    return { ok: true, username: target.username };
  });

  app.delete("/api/v1/orgs/:slug/teams/:team/members/:username", async (req) => {
    const p = req.params as { slug: string; team: string; username: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const target = await getUserByUsername(p.username);
    if (!target) throw notFound("user not found");
    const team = await pool.query("SELECT id FROM teams WHERE org_id=$1 AND slug=$2", [org.id, p.team]);
    if (!team.rows.length) throw notFound("team not found");
    const { rowCount } = await pool.query("DELETE FROM team_members WHERE team_id=$1 AND user_id=$2", [team.rows[0].id, target.id]);
    if (!rowCount) throw notFound("team member not found");
    await auditLog(user.id, "team.member.remove", "team_member", target.id, { org: org.slug, team: p.team }, org.id, null);
    return { ok: true };
  });

  app.post("/api/v1/orgs/:slug/teams/:team/repos", async (req) => {
    const p = req.params as { slug: string; team: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const b = (req.body || {}) as { repo?: string; permission?: string };
    if (!b.repo || !b.permission || !["Read", "Triage", "Write", "Maintain", "Admin"].includes(b.permission)) {
      throw badRequest("repo (owner/name) and a valid permission are required");
    }
    const [o, r] = b.repo.split("/");
    if (!o || !r) throw badRequest("repo must be owner/name");
    const { resolveRepo } = await import("../collab-shared");
    const repo = await resolveRepo(o, r);
    if (repo.org_id !== org.id) throw badRequest("only repositories owned by this organisation can be added to its teams");
    const team = await pool.query("SELECT id FROM teams WHERE org_id=$1 AND slug=$2", [org.id, p.team]);
    if (!team.rows.length) throw notFound("team not found");
    await pool.query(
      `INSERT INTO team_repos (team_id, repo_id, permission) VALUES ($1,$2,$3)
       ON CONFLICT (team_id, repo_id) DO UPDATE SET permission=EXCLUDED.permission`,
      [team.rows[0].id, repo.id, b.permission],
    );
    await auditLog(user.id, "team.repo.add", "team_repo", repo.id, { org: org.slug, team: p.team, permission: b.permission }, org.id, repo.id);
    return { ok: true, repo: b.repo, permission: b.permission };
  });

  app.delete("/api/v1/orgs/:slug/teams/:team/repos/:owner/:repo", async (req) => {
    const p = req.params as { slug: string; team: string; owner: string; repo: string };
    const { org, user } = await requireOrgMember(req, p.slug, true);
    const { resolveRepo } = await import("../collab-shared");
    const repo = await resolveRepo(p.owner, p.repo);
    const team = await pool.query("SELECT id FROM teams WHERE org_id=$1 AND slug=$2", [org.id, p.team]);
    if (!team.rows.length) throw notFound("team not found");
    const { rowCount } = await pool.query("DELETE FROM team_repos WHERE team_id=$1 AND repo_id=$2", [team.rows[0].id, repo.id]);
    if (!rowCount) throw notFound("team repo not found");
    await auditLog(user.id, "team.repo.remove", "team_repo", repo.id, { org: org.slug, team: p.team }, org.id, repo.id);
    return { ok: true };
  });
}
