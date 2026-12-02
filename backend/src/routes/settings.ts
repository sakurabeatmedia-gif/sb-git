/**
 * SB Git — Repo settings (collab agent): general, collaborators,
 * branch protection, webhooks (+ ping, deliveries, redelivery with
 * HMAC X-Hub-Signature-256), deploy keys.
 *
 * ACCESS RULE (GitHub parity): every GET in this file is Admin-only
 * via requireRepoRoleOr404 — anonymous callers on a public repo get
 * 404 (the repo's settings are hidden, not merely forbidden), and so
 * does any signed-in user below Admin. The level is uniformly Admin,
 * not per-endpoint minimums (e.g. not Read for the collaborators
 * list): all of these GETs exist only to back the admin Settings
 * pages in the dashboard (dashboard/src/pages/RepoSettings.tsx),
 * GitHub shows the collaborators list only to people who may
 * push/admin, and the mutations next to each GET were already
 * Admin-gated — a Read-level GET would have exposed exactly the data
 * the Admin-only POST/DELETE next to it protects. Nothing here is
 * loosened: mutations stay requireRepoRole(..., "Admin").
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { config, pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRole, requireRepoRoleOr404, getUserByUsername,
  encryptSecret, decryptSecret, hmacSign, auditLog, repoBarePath,
} from "../collab-shared";

const ROLES = ["Read", "Triage", "Write", "Maintain", "Admin"];

export function registerSettingsRoutes(app: FastifyInstance): void {
  // ---- general settings ----
  app.patch("/api/v1/repos/:owner/:repo/settings/general", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as {
      description?: string; website?: string; topics?: string[]; visibility?: string;
      default_branch?: string; has_issues?: boolean; has_projects?: boolean;
      has_wiki?: boolean; has_discussions?: boolean;
    };
    if (b.visibility && !["public", "private"].includes(b.visibility)) throw badRequest("visibility must be public or private");
    if (b.topics && (!Array.isArray(b.topics) || b.topics.some((t) => !/^[a-z0-9][a-z0-9-]{0,49}$/.test(t)))) throw badRequest("topics must be lowercase slugs");
    const { rows } = await pool.query(
      `UPDATE repos SET description=COALESCE($2,description), website=COALESCE($3,website),
         topics=COALESCE($4,topics), visibility=COALESCE($5,visibility),
         default_branch=COALESCE($6,default_branch),
         has_issues=COALESCE($7,has_issues), has_projects=COALESCE($8,has_projects),
         has_wiki=COALESCE($9,has_wiki), has_discussions=COALESCE($10,has_discussions),
         updated_at=now() WHERE id=$1 RETURNING id, name, description, website, topics, visibility, default_branch, has_issues, has_projects, has_wiki, has_discussions`,
      [repo.id, b.description ?? null, b.website ?? null, b.topics || null, b.visibility || null, b.default_branch || null, b.has_issues ?? null, b.has_projects ?? null, b.has_wiki ?? null, b.has_discussions ?? null],
    );
    return { repo: rows[0] };
  });

  // ---- features ----
  // GET /api/v1/repos/:owner/:repo/settings/features
  // The dashboard's FeaturesSection (dashboard/src/pages/RepoSettings.tsx,
  // General tab) GETs this and renders the whole response verbatim as
  // JSON, so it reads no specific field — but the four flags are the
  // contract: the same has_issues / has_projects / has_wiki /
  // has_discussions columns PATCH /settings/general already writes (and
  // GET /api/v1/repos/:owner/:repo returns), stored on repos since
  // 001_init.sql (DEFAULT TRUE). No new table or migration: this GET is
  // the read counterpart of that PATCH.
  // Access follows this file's rule: Admin-only via requireRepoRoleOr404
  // — anonymous callers (even on a public repo) and signed-in users
  // below Admin get 404, same as the other Settings GETs; the Settings
  // pages are admin pages.
  app.get("/api/v1/repos/:owner/:repo/settings/features", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query(
      "SELECT has_issues, has_projects, has_wiki, has_discussions FROM repos WHERE id=$1",
      [repo.id],
    );
    if (!rows.length) throw notFound(`repository not found: ${p.owner}/${p.repo}`);
    return {
      has_issues: rows[0].has_issues,
      has_projects: rows[0].has_projects,
      has_wiki: rows[0].has_wiki,
      has_discussions: rows[0].has_discussions,
    };
  });

  // ---- collaborators ----
  app.get("/api/v1/repos/:owner/:repo/settings/collaborators", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query(
      `SELECT c.user_id, c.role, u.username FROM collaborators c JOIN users u ON u.id=c.user_id
        WHERE c.repo_id=$1 ORDER BY u.username`,
      [repo.id],
    );
    return { collaborators: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/settings/collaborators", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { username?: string; role?: string };
    if (!b.username || !b.role || !ROLES.includes(b.role)) throw badRequest("username and a valid role (Read|Triage|Write|Maintain|Admin) are required");
    const target = await getUserByUsername(b.username);
    if (!target) throw badRequest(`unknown user: ${b.username}`);
    // Personal repos only: the owner already has Admin access. For org
    // repos the creator is NOT automatically an Admin (see roleFor in
    // collab-shared.ts), so they may be added here explicitly — that is
    // the migration path for a creator who still needs access.
    if (!repo.org_id && target.id === repo.owner_id) throw badRequest("the owner already has Admin access");
    // Org repos: the org owner already has Admin via their org role
    // (orgRoleFor in util.ts), so adding them as a repo collaborator
    // would be redundant — same bar as the creator check above.
    if (repo.org_id) {
      const om = await pool.query("SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2", [repo.org_id, target.id]);
      if (om.rows[0]?.role === "owner") throw badRequest("the organisation owner already has Admin access");
    }
    await pool.query(
      `INSERT INTO collaborators (repo_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (repo_id, user_id) DO UPDATE SET role=EXCLUDED.role`,
      [repo.id, target.id, b.role],
    );
    await auditLog(user.id, "collaborator.add", "repo_collaborator", target.id, { repo: `${repo.owner_name}/${repo.name}`, role: b.role }, null, repo.id);
    return { ok: true, username: target.username, role: b.role };
  });

  app.delete("/api/v1/repos/:owner/:repo/settings/collaborators/:username", async (req) => {
    const p = req.params as { owner: string; repo: string; username: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const target = await getUserByUsername(p.username);
    if (!target) throw notFound("user not found");
    const { rowCount } = await pool.query("DELETE FROM collaborators WHERE repo_id=$1 AND user_id=$2", [repo.id, target.id]);
    if (!rowCount) throw notFound("collaborator not found");
    await auditLog(user.id, "collaborator.remove", "repo_collaborator", target.id, { repo: `${repo.owner_name}/${repo.name}` }, null, repo.id);
    return { ok: true };
  });

  // ---- branch protection ----
  app.get("/api/v1/repos/:owner/:repo/settings/branches/:branch/protection", async (req) => {
    const p = req.params as { owner: string; repo: string; branch: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query("SELECT * FROM branch_protections WHERE repo_id=$1 AND branch=$2", [repo.id, decodeURIComponent(p.branch)]);
    if (!rows.length) return { protection: null };
    return { protection: rows[0] };
  });

  app.get("/api/v1/repos/:owner/:repo/settings/branches/protection", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query("SELECT * FROM branch_protections WHERE repo_id=$1 ORDER BY branch", [repo.id]);
    return { protections: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/settings/branches/:branch/protection", async (req) => {
    const p = req.params as { owner: string; repo: string; branch: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as {
      require_reviews?: boolean; required_approvals?: number; require_status_checks?: boolean;
      required_status_checks?: string[]; require_conversation_resolution?: boolean;
      block_force_push?: boolean; block_deletion?: boolean; restrict_pushers?: string[];
    };
    const branch = decodeURIComponent(p.branch);
    const { rows } = await pool.query(
      `INSERT INTO branch_protections (repo_id, branch, require_reviews, required_approvals, require_status_checks,
         required_status_checks, require_conversation_resolution, block_force_push, block_deletion, restrict_pushers)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (repo_id, branch) DO UPDATE SET
         require_reviews=EXCLUDED.require_reviews, required_approvals=EXCLUDED.required_approvals,
         require_status_checks=EXCLUDED.require_status_checks, required_status_checks=EXCLUDED.required_status_checks,
         require_conversation_resolution=EXCLUDED.require_conversation_resolution,
         block_force_push=EXCLUDED.block_force_push, block_deletion=EXCLUDED.block_deletion,
         restrict_pushers=EXCLUDED.restrict_pushers, updated_at=now()
       RETURNING *`,
      [repo.id, branch, !!b.require_reviews, Math.max(1, Number(b.required_approvals) || 1), !!b.require_status_checks,
       JSON.stringify(b.required_status_checks || []), !!b.require_conversation_resolution,
       b.block_force_push !== false, b.block_deletion !== false, JSON.stringify(b.restrict_pushers || [])],
    );
    await auditLog(user.id, "branch_protection.set", "branch_protection", rows[0].id, { repo: `${repo.owner_name}/${repo.name}`, branch }, null, repo.id);
    return { protection: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/settings/branches/:branch/protection", async (req) => {
    const p = req.params as { owner: string; repo: string; branch: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const { rowCount } = await pool.query("DELETE FROM branch_protections WHERE repo_id=$1 AND branch=$2", [repo.id, decodeURIComponent(p.branch)]);
    if (!rowCount) throw notFound("branch protection not found");
    await auditLog(user.id, "branch_protection.remove", "branch_protection", null, { repo: `${repo.owner_name}/${repo.name}`, branch: p.branch }, null, repo.id);
    return { ok: true };
  });

  // ---- webhooks ----
  app.get("/api/v1/repos/:owner/:repo/settings/webhooks", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query(
      "SELECT id, url, content_type, events, active, created_at, (secret_enc IS NOT NULL) AS has_secret FROM webhooks WHERE repo_id=$1 ORDER BY created_at",
      [repo.id],
    );
    return { webhooks: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/settings/webhooks", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { url?: string; secret?: string; events?: string[]; content_type?: string; active?: boolean };
    if (!b.url || !/^https?:\/\/.+/.test(b.url)) throw badRequest("url must be an http(s) URL");
    if (b.events && (!Array.isArray(b.events) || b.events.some((e) => typeof e !== "string"))) throw badRequest("events must be an array of event names");
    const { rows } = await pool.query(
      `INSERT INTO webhooks (repo_id, url, secret_enc, content_type, events, active)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, url, content_type, events, active, created_at`,
      [repo.id, b.url, b.secret ? encryptSecret(b.secret) : null, b.content_type || "json", JSON.stringify(b.events || ["*"]), b.active !== false],
    );
    return { webhook: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/settings/webhooks/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const { rowCount } = await pool.query("DELETE FROM webhooks WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rowCount) throw notFound("webhook not found");
    return { ok: true };
  });

  app.get("/api/v1/repos/:owner/:repo/settings/webhooks/:id/deliveries", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    // IDOR fix: a delivery is readable only when its webhook belongs
    // to the repo in the path. Previously the query filtered on
    // webhook_id alone (and the resolved repo was discarded with
    // `void repo;`), so any webhook id from any repo could be read
    // through this repo's URL.
    const { rows } = await pool.query(
      `SELECT d.* FROM webhook_deliveries d
          JOIN webhooks w ON w.id = d.webhook_id
         WHERE d.webhook_id = $1 AND w.repo_id = $2
         ORDER BY d.created_at DESC LIMIT 50`,
      [p.id, repo.id],
    );
    return { deliveries: rows };
  });

  async function deliverOnce(webhookId: string, event: string, payload: Record<string, unknown>, redeliveryOf?: string): Promise<Record<string, unknown>> {
    const { rows } = await pool.query("SELECT url, secret_enc FROM webhooks WHERE id=$1", [webhookId]);
    if (!rows.length) throw notFound("webhook not found");
    const body = JSON.stringify({ event, ...payload });
    const secret = rows[0].secret_enc ? (() => { try { return decryptSecret(rows[0].secret_enc); } catch { return ""; } })() : "";
    let status: number | null = null;
    let respBody = "";
    let ok = false;
    try {
      const res = await fetch(rows[0].url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-GitHub-Event": event, "X-Hub-Signature-256": secret ? hmacSign(secret, body) : "", "User-Agent": "SB-Git-Hookshot" },
        body, signal: AbortSignal.timeout(10000),
      });
      status = res.status;
      respBody = (await res.text()).slice(0, 2000);
      ok = res.ok;
    } catch (err) {
      respBody = String((err as Error).message || err).slice(0, 2000);
    }
    const { rows: d } = await pool.query(
      `INSERT INTO webhook_deliveries (webhook_id, event, payload, status_code, response_body, success, redelivery_of)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [webhookId, event, payload, status, respBody, ok, redeliveryOf || null],
    );
    return d[0];
  }

  app.post("/api/v1/repos/:owner/:repo/settings/webhooks/:id/ping", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const hook = await pool.query("SELECT id FROM webhooks WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!hook.rows.length) throw notFound("webhook not found");
    const delivery = await deliverOnce(p.id, "ping", { zen: "SB Git webhook ping", hook_id: p.id, repository: `${repo.owner_name}/${repo.name}` });
    return { delivery };
  });

  app.post("/api/v1/repos/:owner/:repo/settings/webhooks/:id/deliveries/:did/redeliver", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; did: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const hook = await pool.query("SELECT id FROM webhooks WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!hook.rows.length) throw notFound("webhook not found");
    const { rows } = await pool.query("SELECT event, payload FROM webhook_deliveries WHERE id=$1 AND webhook_id=$2", [p.did, p.id]);
    if (!rows.length) throw notFound("delivery not found");
    const delivery = await deliverOnce(p.id, rows[0].event, rows[0].payload as Record<string, unknown>, p.did);
    return { delivery };
  });

  // ---- actions permissions ----
  // Per-repo Actions setting (table repo_action_settings, migration 004).
  // The dashboard (RepoSettings.tsx) GETs this and PATCHes { permissions }
  // with one of 'all' | 'local' | 'none'; it renders the GET response as
  // JSON, so the shape below is shown verbatim in the UI.
  app.get("/api/v1/repos/:owner/:repo/settings/actions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query("SELECT permissions FROM repo_action_settings WHERE repo_id=$1", [repo.id]);
    const permissions = rows.length ? (rows[0].permissions as string) : "all";
    return {
      permissions,
      actions_enabled: permissions !== "none",
      runner: "local",
      note: "Runs execute on the local runner (npm run runner on the server). There is no cloud runner fleet.",
    };
  });

  app.patch("/api/v1/repos/:owner/:repo/settings/actions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { permissions?: string };
    if (!b.permissions || !["all", "local", "none"].includes(b.permissions)) {
      throw badRequest("permissions must be one of: all, local, none");
    }
    const { rows } = await pool.query(
      `INSERT INTO repo_action_settings (repo_id, permissions) VALUES ($1,$2)
       ON CONFLICT (repo_id) DO UPDATE SET permissions=EXCLUDED.permissions, updated_at=now()
       RETURNING *`,
      [repo.id, b.permissions],
    );
    await auditLog(user.id, "repo.actions_settings", "repo", repo.id, { repo: `${repo.owner_name}/${repo.name}`, permissions: b.permissions }, null, repo.id);
    return { settings: rows[0], permissions: rows[0].permissions, actions_enabled: rows[0].permissions !== "none" };
  });

  // ---- transfer ----
  // POST /api/v1/repos/:owner/:repo/transfer { owner: "<username or org slug>" }
  // Owner/Admin only. Moves the bare repo directory on disk to the new
  // owner's folder and updates the DB row; rejects name clashes and
  // unknown targets with 400. Transferring into an organisation also
  // requires the caller to be a member of that org (otherwise anyone
  // could dump repos into someone else's org).
  app.post("/api/v1/repos/:owner/:repo/transfer", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { owner?: string };
    const targetName = (b.owner || "").trim();
    if (!targetName) throw badRequest("owner is required (username or organisation slug)");
    if (targetName.toLowerCase() === repo.owner_name.toLowerCase()) throw badRequest(`repository is already owned by ${repo.owner_name}`);
    // Target: a user first, then an organisation (a name can exist in both).
    const targetUser = await getUserByUsername(targetName);
    let targetOrg: { id: string; slug: string } | null = null;
    if (!targetUser) {
      const o = await pool.query("SELECT id, slug FROM orgs WHERE lower(slug)=lower($1)", [targetName]);
      if (!o.rows.length) throw badRequest(`unknown user or organisation: ${targetName}`);
      targetOrg = o.rows[0] as { id: string; slug: string };
      const mem = await pool.query("SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2", [targetOrg.id, user.id]);
      if (!mem.rows.length) throw badRequest(`you are not a member of organisation ${targetOrg.slug} — ask an org owner to accept the transfer`);
    }
    const newOwnerName = targetUser ? targetUser.username : (targetOrg as { slug: string }).slug;
    // L2 helper: does the target really hold a same-named repo right now?
    // Used both for the upfront check and to verify a 23505 before
    // claiming a name clash (a bare 23505 could come from another
    // constraint or a race, and must not be reported as a clash it isn't).
    async function nameClashExists(): Promise<boolean> {
      if (targetUser) {
        const c = await pool.query(
          "SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2) AND id<>$3",
          [targetUser.id, repo.name, repo.id],
        );
        return c.rows.length > 0;
      }
      const c = await pool.query(
        "SELECT 1 FROM repos WHERE org_id=$1 AND lower(name)=lower($2) AND id<>$3",
        [(targetOrg as { id: string }).id, repo.name, repo.id],
      );
      return c.rows.length > 0;
    }
    if (await nameClashExists()) {
      throw badRequest(targetUser
        ? `${targetUser.username} already has a repository named ${repo.name}`
        : `organisation ${newOwnerName} already has a repository named ${repo.name}`);
    }
    // Path disk: oldPath resolving (repo org lama masih di path lama —
    // fallback di repoBarePath), newPath kanonis skema baru untuk
    // pemilik tujuan (org -> orgs/<org>/..., user -> <user>/...).
    // Transfer sekaligus lazy-move repo org lama ke skema baru.
    const oldPath = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const newPath = repoBarePath(newOwnerName, repo.name, !targetUser);
    if (fs.existsSync(newPath)) throw badRequest(`a repository directory already exists at ${newOwnerName}/${repo.name}`);
    // L1: a repo whose bare directory is missing on disk must not be
    // "transferred successfully" — without git data the transfer is a
    // lie (clone/push would 404 under the new owner). Fail loudly and
    // move nothing instead.
    if (!fs.existsSync(oldPath)) {
      throw badRequest(`repository data not found on disk: ${repo.owner_name}/${repo.name} — transfer aborted, nothing was moved (ask an admin to restore ${path.relative(config.reposDir, oldPath)})`);
    }
    // L3: remember the source org (if any) before the UPDATE rewrites it.
    const fromOrgId: string | null = (repo as { org_id?: string | null }).org_id || null;
    const fromOwnerName = repo.owner_name;
    let moved = false;
    try {
      fs.mkdirSync(path.dirname(newPath), { recursive: true });
      fs.renameSync(oldPath, newPath);
      moved = true;
      try {
        if (targetUser) {
          await pool.query(
            "UPDATE repos SET owner_id=$2, org_id=NULL, owner_type='user', updated_at=now() WHERE id=$1",
            [repo.id, targetUser.id],
          );
        } else {
          await pool.query(
            "UPDATE repos SET org_id=$2, owner_type='org', updated_at=now() WHERE id=$1",
            [repo.id, (targetOrg as { id: string }).id],
          );
        }
      } catch (err) {
        // DB failed after the disk move: move the bare repo back so the
        // DB row and the disk never disagree about the owner.
        if (moved) {
          try { fs.renameSync(newPath, oldPath); } catch { /* best effort */ }
        }
        if ((err as { code?: string }).code === "23505") {
          if (await nameClashExists()) throw badRequest(`${newOwnerName} already has a repository named ${repo.name}`);
          throw badRequest("transfer failed due to a database conflict — please retry (no repository was moved)");
        }
        throw err;
      }
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        if (await nameClashExists()) throw badRequest(`${newOwnerName} already has a repository named ${repo.name}`);
        throw badRequest("transfer failed due to a database conflict — please retry (no repository was moved)");
      }
      throw err;
    }
    await auditLog(user.id, "repo.transfer", "repo", repo.id,
      {
        repo: `${fromOwnerName}/${repo.name}`,
        from: fromOwnerName,
        from_org: fromOrgId ? fromOwnerName : null,
        to: newOwnerName,
        to_org: targetOrg ? (targetOrg as { slug: string }).slug : null,
      },
      targetOrg ? (targetOrg as { id: string }).id : fromOrgId, repo.id);
    return { ok: true, repo: { owner: newOwnerName, name: repo.name, full_name: `${newOwnerName}/${repo.name}` } };
  });

  // ---- deploy keys ----
  // Stored in CORE's table if present (deploy_keys), otherwise in a
  // collab-owned fallback table created here on first use.
  async function ensureDeployKeysTable(): Promise<void> {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS deploy_keys (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
         title text NOT NULL, key text NOT NULL, fingerprint text NOT NULL DEFAULT '',
         read_only boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
  }

  app.get("/api/v1/repos/:owner/:repo/settings/deploy-keys", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    await ensureDeployKeysTable();
    const { rows } = await pool.query("SELECT id, title, fingerprint, read_only, created_at FROM deploy_keys WHERE repo_id=$1 ORDER BY created_at", [repo.id]);
    return { deploy_keys: rows, note: "Deploy keys are stored for future SSH transport; git-over-SSH is not yet implemented (see contract: SSH transport is v2)." };
  });

  app.post("/api/v1/repos/:owner/:repo/settings/deploy-keys", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { title?: string; key?: string; read_only?: boolean };
    if (!b.title || !b.key) throw badRequest("title and key are required");
    if (!/^ssh-(rsa|ed25519|ecdsa|dss) /.test(b.key.trim())) throw badRequest("key must be an SSH public key (ssh-rsa / ssh-ed25519 / ssh-ecdsa)");
    await ensureDeployKeysTable();
    const fp = crypto.createHash("sha256").update(Buffer.from(b.key.trim().split(/\s+/)[1] || "", "base64")).digest("base64");
    const { rows } = await pool.query(
      "INSERT INTO deploy_keys (repo_id, title, key, fingerprint, read_only) VALUES ($1,$2,$3,$4,$5) RETURNING id, title, fingerprint, read_only, created_at",
      [repo.id, b.title, b.key.trim(), `SHA256:${fp}`, b.read_only !== false],
    );
    return { deploy_key: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/settings/deploy-keys/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    await ensureDeployKeysTable();
    const { rowCount } = await pool.query("DELETE FROM deploy_keys WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rowCount) throw notFound("deploy key not found");
    return { ok: true };
  });
}
