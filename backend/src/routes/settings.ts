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
  badRequest, forbidden, notFound, requireAuth, requireRepoRole,
  requireRepoRoleOr404, resolveRepo, getUserByUsername,
  encryptSecret, decryptSecret, hmacSign, auditLog, repoBarePath,
} from "../collab-shared";
import { getPagesSettings, setPagesSettings, type PagesSource } from "../pages-settings";
import { toUiStatus } from "./domains";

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

  // ---- pages ----
  // GET /api/v1/repos/:owner/:repo/settings/pages
  // GAP-1 (audit domain 2026-12-03): endpoint ini TIDAK ADA padahal
  // dashboard PagesSection (RepoSettings.tsx) memanggilnya — panel Pages
  // di live menampilkan ErrorBox. Bentuk respons = kontrak yang dibaca
  // UI: { pages: { enabled, source, custom_domains[] } }.
  // - enabled/source dari tabel repo_pages (migrasi 014); tanpa baris,
  //   default enabled=true + source gh-pages (perilaku live sekarang).
  // - custom_domains = fallback daftar domain dashboard bila endpoint
  //   daftar domain gagal; bentuknya sama seperti GET .../settings/domains
  //   (status kosakata dashboard via toUiStatus + reason).
  // Access mengikuti aturan file ini: Admin-only via requireRepoRoleOr404.
  app.get("/api/v1/repos/:owner/:repo/settings/pages", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const settings = await getPagesSettings(repo.id);
    const { rows } = await pool.query(
      `SELECT hostname, status, error_message, created_at FROM custom_domains
        WHERE repo_id=$1 ORDER BY created_at`,
      [repo.id],
    ).catch(() => ({ rows: [] as Array<{ hostname: string; status: string; error_message: string | null; created_at: string }> }));
    return {
      pages: {
        enabled: settings.enabled,
        source: settings.source,
        custom_domains: rows.map((r) => ({
          domain: r.hostname,
          status: toUiStatus(r.status),
          reason: r.error_message || undefined,
          created_at: r.created_at,
        })),
      },
    };
  });

  // POST /api/v1/repos/:owner/:repo/settings/pages { enabled, source }
  // Dashboard save() memanggil api(`${base}/pages`, { body }) tanpa
  // method eksplisit — api() memakai POST bila ada body (lihat
  // dashboard/src/lib/api.ts). PATCH tidak dipakai UI, jadi hanya POST.
  app.post("/api/v1/repos/:owner/:repo/settings/pages", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { enabled?: unknown; source?: unknown };
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") {
      throw badRequest("enabled must be a boolean");
    }
    if (b.source !== undefined && b.source !== "gh-pages" && b.source !== "docs") {
      throw badRequest("source must be one of: gh-pages, docs");
    }
    const current = await getPagesSettings(repo.id);
    const next = await setPagesSettings(
      repo.id,
      b.enabled !== undefined ? (b.enabled as boolean) : current.enabled,
      (b.source as PagesSource) || current.source,
    );
    await auditLog(user.id, "repo.pages_settings", "repo", repo.id,
      { repo: `${repo.owner_name}/${repo.name}`, enabled: next.enabled, source: next.source }, null, repo.id);
    return { pages: { enabled: next.enabled, source: next.source } };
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

  // ---- transfer (dua langkah, ronde 4 TINGGI-4) ----
  // GitHub parity: transfer repo TIDAK langsung jadi dalam satu
  // panggilan. POST /transfer hanya membuat permintaan PENDING (tabel
  // repo_transfers, migrasi 008, kedaluwarsa 7 hari); repo baru pindah
  // saat penerima menyetujui lewat POST /transfer/:id/accept.
  //   - target user  : hanya user tujuan yang boleh menyetujui.
  //   - target org   : hanya OWNER org tujuan yang boleh menyetujui.
  //     Pemindah yang juga owner org tujuan boleh menyetujui sendiri
  //     (syarat "pemindah adalah owner org ATAU persetujuan owner org"
  //     terpenuhi); pemindah yang hanya anggota biasa TIDAK bisa —
  //     harus ada owner org yang menyetujui. Meminta transfer ke org
  //     tetap mensyaratkan pemindah adalah anggota org itu.
  // Transfer yang sudah selesai sebelum ronde 4 tidak berubah (tidak
  // ada baris repo_transfers untuk mereka, dan tidak dibuatkan).
  // Satu repo hanya boleh punya satu permintaan pending (unique index
  // parsial di migrasi 008); permintaan kedaluwarsa ditandai 'expired'
  // saat ada permintaan/keputusan baru menyentuhnya.

  async function expireStaleTransfers(repoId: string): Promise<void> {
    await pool.query(
      `UPDATE repo_transfers SET status='expired', decided_at=now()
        WHERE repo_id=$1 AND status='pending' AND expires_at < now()`,
      [repoId],
    );
  }

  async function loadTransferOr404(transferId: string, repoId: string) {
    const { rows } = await pool.query(
      "SELECT * FROM repo_transfers WHERE id=$1 AND repo_id=$2",
      [transferId, repoId],
    );
    if (!rows.length) throw notFound("transfer request not found");
    return rows[0] as {
      id: string; repo_id: string; requested_by: string; to_type: string;
      to_user_id: string | null; to_org_id: string | null; status: string;
      created_at: string; expires_at: string;
    };
  }

  // Pemindah / penerima / owner org tujuan yang boleh memutuskan.
  // Mengembalikan user yang terautentikasi, atau melempar 403.
  async function requireTransferDecider(
    req: import("fastify").FastifyRequest,
    transfer: { to_type: string; to_user_id: string | null; to_org_id: string | null; requested_by: string },
    allowRequesterCancel: boolean,
  ) {
    const user = await requireAuth(req);
    if (transfer.to_type === "user") {
      if (transfer.to_user_id === user.id) return user;
    } else {
      const om = await pool.query(
        "SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2",
        [transfer.to_org_id, user.id],
      );
      if (om.rows.length && om.rows[0].role === "owner") return user;
    }
    // Pembatalan juga boleh dilakukan peminta sendiri.
    if (allowRequesterCancel && transfer.requested_by === user.id) return user;
    throw forbidden("only the recipient — or, for an organisation target, an owner of that organisation — can decide this transfer");
  }

  // Pelaksanaan pemindahan yang sebenarnya (diekstrak dari handler
  // transfer satu-langkah yang lama): pindah direktori bare repo di
  // disk + UPDATE baris repos, dengan rollback disk bila DB gagal.
  async function executeTransfer(
    repo: { id: string; name: string; org_id: string | null; owner_name: string },
    user: { id: string },
    targetUser: { id: string; username: string } | null,
    targetOrg: { id: string; slug: string } | null,
  ): Promise<string> {
    const newOwnerName = targetUser ? targetUser.username : (targetOrg as { slug: string }).slug;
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
    return newOwnerName;
  }

  // POST /api/v1/repos/:owner/:repo/transfer { owner: "<username or org slug>" }
  // Owner/Admin only. Membuat permintaan transfer PENDING — repo BELUM
  // pindah sampai disetujui (lihat /transfer/:id/accept di bawah).
  app.post("/api/v1/repos/:owner/:repo/transfer", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Admin");
    const b = (req.body || {}) as { owner?: string };
    const targetName = (b.owner || "").trim();
    if (!targetName) throw badRequest("owner is required (username or organisation slug)");
    if (targetName.toLowerCase() === repo.owner_name.toLowerCase()) throw badRequest(`repository is already owned by ${repo.owner_name}`);
    // Target: a user first, then an organisation (a name can exist in both —
    // tidak lagi mungkin sejak namespace disatukan ronde 4, TINGGI-3, tapi
    // urutan ini dipertahankan sebagai lookup, bukan precedence).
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
    const toType = targetUser ? "user" : "org";
    // Tabrakan nama dicek di muka (dan dicek ulang saat accept).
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
    await expireStaleTransfers(repo.id);
    const pending = await pool.query(
      "SELECT id FROM repo_transfers WHERE repo_id=$1 AND status='pending'",
      [repo.id],
    );
    if (pending.rows.length) {
      throw badRequest("a transfer request is already pending for this repository — accept or decline it first");
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO repo_transfers (repo_id, requested_by, to_type, to_user_id, to_org_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [repo.id, user.id, toType, targetUser ? targetUser.id : null, targetOrg ? targetOrg.id : null],
      );
      await auditLog(user.id, "repo.transfer.request", "repo_transfer", rows[0].id,
        { repo: `${repo.owner_name}/${repo.name}`, to: newOwnerName, to_type: toType },
        targetOrg ? targetOrg.id : null, repo.id);
      return {
        ok: true,
        status: "pending",
        transfer: { ...rows[0], to: newOwnerName },
        message: toType === "org"
          ? `Transfer requested. An owner of organisation ${newOwnerName} must accept it before the repository moves.`
          : `Transfer requested. ${newOwnerName} must accept it before the repository moves.`,
      };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw badRequest("a transfer request is already pending for this repository — accept or decline it first");
      }
      throw err;
    }
  });

  // Daftar permintaan transfer repo ini (Admin repo).
  app.get("/api/v1/repos/:owner/:repo/transfers", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    await expireStaleTransfers(repo.id);
    const { rows } = await pool.query(
      `SELECT t.*, u.username AS requested_by_username,
              COALESCE(tu.username, o.slug) AS to_name
         FROM repo_transfers t
         JOIN users u ON u.id = t.requested_by
         LEFT JOIN users tu ON tu.id = t.to_user_id
         LEFT JOIN orgs o ON o.id = t.to_org_id
        WHERE t.repo_id=$1 ORDER BY t.created_at DESC`,
      [repo.id],
    );
    return { transfers: rows };
  });

  // Permintaan transfer yang menunggu keputusan SAYA: yang ditujukan
  // ke saya sebagai user, atau ke org yang saya owneri. Dipakai
  // frontend untuk menampilkan "transfer masuk" tanpa harus tahu id-nya.
  app.get("/api/v1/transfers/pending", async (req) => {
    const user = await requireAuth(req);
    const { rows } = await pool.query(
      `SELECT t.*, r.name AS repo_name, COALESCE(ru.username, ro.slug) AS repo_owner,
              u.username AS requested_by_username,
              COALESCE(tu.username, o.slug) AS to_name
         FROM repo_transfers t
         JOIN repos r ON r.id = t.repo_id
         LEFT JOIN users ru ON ru.id = r.owner_id AND r.org_id IS NULL
         LEFT JOIN orgs ro ON ro.id = r.org_id
         JOIN users u ON u.id = t.requested_by
         LEFT JOIN users tu ON tu.id = t.to_user_id
         LEFT JOIN orgs o ON o.id = t.to_org_id
        WHERE t.status='pending' AND t.expires_at >= now()
          AND (t.to_user_id=$1 OR t.to_org_id IN (SELECT org_id FROM org_members WHERE user_id=$1 AND role='owner'))
        ORDER BY t.created_at DESC`,
      [user.id],
    );
    return { transfers: rows };
  });

  // Setujui permintaan transfer: repo PINDAH (disk + DB). Hanya
  // penerima (target user) atau owner org tujuan.
  app.post("/api/v1/repos/:owner/:repo/transfers/:id/accept", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    // Penerima / owner-org tujuan belum tentu Admin repo, jadi otorisasi
    // di sini HANYA requireTransferDecider (bukan requireRepoRole).
    const repo = await resolveRepo(p.owner, p.repo);
    await expireStaleTransfers(repo.id);
    const transfer = await loadTransferOr404(p.id, repo.id);
    if (transfer.status === "expired" || new Date(transfer.expires_at).getTime() < Date.now()) {
      throw badRequest("this transfer request has expired — ask the repository admin to request the transfer again");
    }
    if (transfer.status !== "pending") throw badRequest(`transfer request is already ${transfer.status}`);
    const decider = await requireTransferDecider(req, transfer, false);
    // Target segar (user/org bisa berubah sejak permintaan dibuat).
    let targetUser: { id: string; username: string } | null = null;
    let targetOrg: { id: string; slug: string } | null = null;
    if (transfer.to_type === "user" && transfer.to_user_id) {
      const u = await pool.query("SELECT id, username FROM users WHERE id=$1", [transfer.to_user_id]);
      if (!u.rows.length) throw badRequest("the recipient user no longer exists — the transfer cannot be accepted");
      targetUser = u.rows[0];
    } else if (transfer.to_org_id) {
      const o = await pool.query("SELECT id, slug FROM orgs WHERE id=$1", [transfer.to_org_id]);
      if (!o.rows.length) throw badRequest("the target organisation no longer exists — the transfer cannot be accepted");
      targetOrg = o.rows[0];
    }
    const newOwnerName = await executeTransfer(repo, decider, targetUser, targetOrg);
    await pool.query(
      "UPDATE repo_transfers SET status='accepted', decided_at=now(), decided_by=$2 WHERE id=$1",
      [transfer.id, decider.id],
    );
    await auditLog(decider.id, "repo.transfer.accept", "repo_transfer", transfer.id,
      { repo: `${repo.owner_name}/${repo.name}`, to: newOwnerName },
      targetOrg ? targetOrg.id : null, repo.id);
    return { ok: true, status: "accepted", repo: { owner: newOwnerName, name: repo.name, full_name: `${newOwnerName}/${repo.name}` } };
  });

  // Tolak permintaan transfer. Hanya penerima / owner org tujuan, atau
  // peminta sendiri (membatalkan permintaannya).
  app.post("/api/v1/repos/:owner/:repo/transfers/:id/decline", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const repo = await resolveRepo(p.owner, p.repo);
    const transfer = await loadTransferOr404(p.id, repo.id);
    if (transfer.status !== "pending") throw badRequest(`transfer request is already ${transfer.status}`);
    const decider = await requireTransferDecider(req, transfer, true);
    await pool.query(
      "UPDATE repo_transfers SET status='declined', decided_at=now(), decided_by=$2 WHERE id=$1",
      [transfer.id, decider.id],
    );
    await auditLog(decider.id, "repo.transfer.decline", "repo_transfer", transfer.id,
      { repo: `${repo.owner_name}/${repo.name}` }, null, repo.id);
    return { ok: true, status: "declined" };
  });

  // Batalkan permintaan transfer (peminta, atau penerima/owner org).
  app.delete("/api/v1/repos/:owner/:repo/transfers/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const repo = await resolveRepo(p.owner, p.repo);
    const transfer = await loadTransferOr404(p.id, repo.id);
    if (transfer.status !== "pending") throw badRequest(`transfer request is already ${transfer.status}`);
    const decider = await requireTransferDecider(req, transfer, true);
    await pool.query(
      "UPDATE repo_transfers SET status='cancelled', decided_at=now(), decided_by=$2 WHERE id=$1",
      [transfer.id, decider.id],
    );
    await auditLog(decider.id, "repo.transfer.cancel", "repo_transfer", transfer.id,
      { repo: `${repo.owner_name}/${repo.name}` }, null, repo.id);
    return { ok: true, status: "cancelled" };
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
    return { deploy_keys: rows, note: "Deploy keys authenticate git-over-SSH for this repo only (read-only unless read_only=false)." };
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
