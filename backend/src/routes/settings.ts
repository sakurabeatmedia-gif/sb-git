/**
 * SB Git — Repo settings (collab agent): general, collaborators,
 * branch protection, webhooks (+ ping, deliveries, redelivery with
 * HMAC X-Hub-Signature-256), deploy keys.
 */
import * as crypto from "crypto";
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRead, requireRepoRole, getUserByUsername,
  encryptSecret, decryptSecret, hmacSign, auditLog,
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

  // ---- collaborators ----
  app.get("/api/v1/repos/:owner/:repo/settings/collaborators", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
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
    if (target.id === repo.owner_id) throw badRequest("the owner already has Admin access");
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
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM branch_protections WHERE repo_id=$1 AND branch=$2", [repo.id, decodeURIComponent(p.branch)]);
    if (!rows.length) return { protection: null };
    return { protection: rows[0] };
  });

  app.get("/api/v1/repos/:owner/:repo/settings/branches/protection", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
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
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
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
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      "SELECT * FROM webhook_deliveries WHERE webhook_id=$1 ORDER BY created_at DESC LIMIT 50",
      [p.id],
    );
    void repo;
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
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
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
