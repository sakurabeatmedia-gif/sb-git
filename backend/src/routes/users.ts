import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { repoDiskPath } from "../git";
import {
  authenticate,
  audit,
  errMessage,
  publicUser,
  requireAuth,
  runOk,
} from "../util";

/**
 * Users / profile / explore routes (BACKEND-CORE scope).
 * Contribution counts come from real git history (git log --author over
 * the user's own repos) plus real DB counts — nothing is invented.
 * Pinned repositories come from the `pins` table (migration 003),
 * max 6 per user, ordered by pin position.
 */

// Ronde 4, TINGGI-2: Viewer tidak lagi membawa is_admin untuk
// visibilitas repo — site admin bukan lagi bisa melihat repo privat
// orang lain di profil. Viewer hanya { id }.
type Viewer = { id: string } | null;

interface RepoRow {
  id: string;
  owner_username: string;
  name: string;
  description: string | null;
  visibility: string;
  default_branch: string;
  topics: string[];
  is_fork: boolean;
  stars: number;
  forks: number;
  watchers: number;
  created_at: string;
  updated_at: string;
  position?: number;
}

function repoSummary(r: RepoRow): Record<string, unknown> {
  return {
    id: r.id,
    owner: r.owner_username,
    name: r.name,
    full_name: `${r.owner_username}/${r.name}`,
    description: r.description,
    visibility: r.visibility,
    default_branch: r.default_branch,
    topics: r.topics,
    is_fork: r.is_fork,
    stars: r.stars,
    forks: r.forks,
    watchers: r.watchers,
    created_at: r.created_at,
    updated_at: r.updated_at,
    ...(r.position !== undefined ? { position: r.position } : {}),
  };
}

/** Pinned repos of a user, in pin order. Private pins are hidden from other viewers. */
async function pinnedReposFor(userId: string, viewer: Viewer): Promise<Record<string, unknown>[]> {
  const r = await pool.query(
    `SELECT r.*, u.username AS owner_username, p.position,
            (SELECT COUNT(*)::int FROM stars s WHERE s.repo_id=r.id) AS stars,
            (SELECT COUNT(*)::int FROM repos f WHERE f.forked_from=r.id) AS forks,
            (SELECT COUNT(*)::int FROM watches w WHERE w.repo_id=r.id) AS watchers
     FROM pins p JOIN repos r ON r.id=p.repo_id JOIN users u ON u.id=r.owner_id
     WHERE p.user_id=$1
       AND (r.visibility='public' OR r.owner_id=$2)
     ORDER BY p.position ASC, p.created_at ASC`,
    [userId, viewer?.id || null],
  );
  return r.rows.map((row) => repoSummary(row as RepoRow));
}

async function countOrZero(sql: string, params: unknown[]): Promise<number> {
  try {
    const r = await pool.query(sql, params);
    return Number(r.rows[0]?.n || 0);
  } catch {
    return 0;
  }
}

export function registerUserRoutes(app: FastifyInstance): void {
  /* ---------------- public profile ---------------- */

  app.get("/api/v1/users/:username", async (req: FastifyRequest, reply: FastifyReply) => {
    const { username } = req.params as { username: string };
    const viewer = await authenticate(req);
    const u = await pool.query(
      "SELECT * FROM users WHERE LOWER(username)=LOWER($1)",
      [username],
    );
    const user = u.rows[0];
    if (!user) return reply.code(404).send({ error: "User not found" });

    const reposR = await pool.query(
      // owner_username = slug org untuk repo org (bukan username pembuat):
      // sebelum ini kontribusi commit repo org tidak pernah terhitung
      // karena repoDiskPath() dipanggil dengan nama pembuat.
      `SELECT r.*, COALESCE(o.slug, u.username) AS owner_username,
              (SELECT COUNT(*)::int FROM stars s WHERE s.repo_id=r.id) AS stars,
              (SELECT COUNT(*)::int FROM repos f WHERE f.forked_from=r.id) AS forks,
              (SELECT COUNT(*)::int FROM watches w WHERE w.repo_id=r.id) AS watchers
       FROM repos r JOIN users u ON u.id=r.owner_id
       LEFT JOIN orgs o ON o.id=r.org_id
       WHERE r.owner_id=$1
         AND (r.visibility='public' OR r.owner_id=$2)
       ORDER BY r.updated_at DESC`,
      [user.id, viewer?.id || null],
    );
    const repos = reposR.rows.map((r) => repoSummary(r as RepoRow));

    const starredR = await pool.query(
      `SELECT r.*, u.username AS owner_username FROM stars s
       JOIN repos r ON r.id=s.repo_id JOIN users u ON u.id=r.owner_id
       WHERE s.user_id=$1
         AND (r.visibility='public' OR r.owner_id=$2)
       ORDER BY s.created_at DESC LIMIT 50`,
      [user.id, viewer?.id || null],
    );
    const starred = starredR.rows.map((r) => ({
      owner: r.owner_username,
      name: r.name,
      full_name: `${r.owner_username}/${r.name}`,
      description: r.description,
      visibility: r.visibility,
    }));

    const followers = await countOrZero(
      "SELECT COUNT(*)::int AS n FROM follows WHERE following_id=$1", [user.id],
    );
    const following = await countOrZero(
      "SELECT COUNT(*)::int AS n FROM follows WHERE follower_id=$1", [user.id],
    );
    const issuesOpened = await countOrZero(
      "SELECT COUNT(*)::int AS n FROM issues WHERE author_id=$1", [user.id],
    );
    const prsOpened = await countOrZero(
      "SELECT COUNT(*)::int AS n FROM prs WHERE author_id=$1", [user.id],
    );

    // Contributions: real commit days from the user's own repos.
    // git log --author matches author name OR email; use the email to
    // avoid matching other people with the same username.
    const contributions: Record<string, number> = {};
    let totalCommits = 0;
    const fs = await import("fs");
    for (const r of reposR.rows.slice(0, 50)) {
      const barePath = repoDiskPath(r.owner_username, r.name, !!r.org_id);
      if (!fs.existsSync(barePath)) continue;
      const logR = await runOk("git", [
        "--git-dir", barePath, "log", "--all",
        `--author=${user.email}`, "--format=%ad", "--date=short",
      ]);
      if (logR.code !== 0) continue;
      for (const day of logR.stdout.split("\n").filter(Boolean)) {
        contributions[day] = (contributions[day] || 0) + 1;
        totalCommits++;
      }
    }

    // GitHub parity: email / is_admin / totp_enabled are not public data.
    // publicUser() includes them, so strip them here (util.ts is owned by
    // another worker) unless the viewer is the profile owner themself.
    const profileUser = publicUser(user);
    if (viewer?.id !== user.id) {
      delete profileUser.email;
      delete profileUser.is_admin;
      delete profileUser.totp_enabled;
    }

    return reply.send({
      user: profileUser,
      repos,
      starred,
      pinned_repos: await pinnedReposFor(user.id, viewer),
      followers,
      following,
      contributions: {
        total_commits: totalCommits,
        issues_opened: issuesOpened,
        prs_opened: prsOpened,
        by_day: contributions,
      },
    });
  });

  /* ---------------- pinned repositories ---------------- */

  app.get("/api/v1/users/:username/pinned", async (req: FastifyRequest, reply: FastifyReply) => {
    const { username } = req.params as { username: string };
    const viewer = await authenticate(req);
    const u = await pool.query(
      "SELECT id FROM users WHERE LOWER(username)=LOWER($1)",
      [username],
    );
    if (!u.rows[0]) return reply.code(404).send({ error: "User not found" });
    return reply.send({ pinned: await pinnedReposFor(u.rows[0].id, viewer) });
  });

  /* ---------------- follow ---------------- */

  app.post("/api/v1/users/:username/follow", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { username } = req.params as { username: string };
    const target = await pool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1)", [username]);
    if (!target.rows[0]) return reply.code(404).send({ error: "User not found" });
    if (target.rows[0].id === user.id) return reply.code(400).send({ error: "You cannot follow yourself" });
    await pool.query(
      "INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [user.id, target.rows[0].id],
    );
    return reply.send({ ok: true });
  });

  app.delete("/api/v1/users/:username/follow", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { username } = req.params as { username: string };
    const target = await pool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1)", [username]);
    if (!target.rows[0]) return reply.code(404).send({ error: "User not found" });
    await pool.query(
      "DELETE FROM follows WHERE follower_id=$1 AND following_id=$2",
      [user.id, target.rows[0].id],
    );
    return reply.send({ ok: true });
  });

  app.get("/api/v1/users/:username/followers", async (req: FastifyRequest, reply: FastifyReply) => {
    const { username } = req.params as { username: string };
    const target = await pool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1)", [username]);
    if (!target.rows[0]) return reply.code(404).send({ error: "User not found" });
    const r = await pool.query(
      `SELECT u.username, u.bio, f.created_at FROM follows f
       JOIN users u ON u.id=f.follower_id WHERE f.following_id=$1 ORDER BY f.created_at DESC`,
      [target.rows[0].id],
    );
    return reply.send({ followers: r.rows });
  });

  app.get("/api/v1/users/:username/following", async (req: FastifyRequest, reply: FastifyReply) => {
    const { username } = req.params as { username: string };
    const target = await pool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1)", [username]);
    if (!target.rows[0]) return reply.code(404).send({ error: "User not found" });
    const r = await pool.query(
      `SELECT u.username, u.bio, f.created_at FROM follows f
       JOIN users u ON u.id=f.following_id WHERE f.follower_id=$1 ORDER BY f.created_at DESC`,
      [target.rows[0].id],
    );
    return reply.send({ following: r.rows });
  });

  /* ---------------- explore ---------------- */

  app.get("/api/v1/explore/trending", async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit || 20) || 20, 1), 50);
    const r = await pool.query(
      `SELECT r.*, u.username AS owner_username,
              (SELECT COUNT(*)::int FROM stars s WHERE s.repo_id=r.id) AS stars,
              (SELECT COUNT(*)::int FROM stars s WHERE s.repo_id=r.id AND s.created_at >= NOW() - INTERVAL '7 days') AS stars_7d,
              (SELECT COUNT(*)::int FROM repos f WHERE f.forked_from=r.id) AS forks,
              (SELECT COUNT(*)::int FROM watches w WHERE w.repo_id=r.id) AS watchers
       FROM repos r JOIN users u ON u.id=r.owner_id
       WHERE r.visibility='public'
       ORDER BY stars_7d DESC, stars DESC, r.updated_at DESC
       LIMIT $1`,
      [limit],
    );
    return reply.send({
      trending: r.rows.map((row) => ({
        owner: row.owner_username,
        name: row.name,
        full_name: `${row.owner_username}/${row.name}`,
        description: row.description,
        topics: row.topics,
        stars: row.stars,
        stars_last_7d: row.stars_7d,
        forks: row.forks,
        watchers: row.watchers,
        updated_at: row.updated_at,
      })),
    });
  });

  app.get("/api/v1/explore/topics", async (_req: FastifyRequest, reply: FastifyReply) => {
    const r = await pool.query(
      `SELECT t AS topic, COUNT(*)::int AS repos
       FROM repos, unnest(topics) AS t
       WHERE visibility='public' AND topics <> '{}'
       GROUP BY t ORDER BY repos DESC, t ASC LIMIT 100`,
    );
    return reply.send({ topics: r.rows });
  });

  /* ---------------- account emails ---------------- */

  // Extra (non-primary) emails live in user_emails (migration 004).
  // Created here too (same ensure-table pattern as deploy_keys in
  // settings.ts) so the endpoint works even if migrations were skipped.
  async function ensureUserEmailsTable(): Promise<void> {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS user_emails (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         email text NOT NULL,
         verified boolean NOT NULL DEFAULT false,
         created_at timestamptz NOT NULL DEFAULT now(),
         UNIQUE (user_id, email)
       )`,
    );
    await pool.query(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_user_emails_email_lower ON user_emails (lower(email))",
    );
  }

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  app.get("/api/v1/settings/emails", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    // Ronde 6, P1-B: status verifikasi kini mengikuti SMTP yang sebenarnya
    // (dulu selalu "not_configured" karena memang belum ada SMTP). Nilai
    // "available" HANYA berarti server SMTP terkonfigurasi — pengiriman
    // tautan verifikasi sendiri belum diimplementasikan di versi ini.
    const { isSmtpConfigured } = await import("../mail");
    const verification = (await isSmtpConfigured()) ? "available" : "not_configured";
    const emails: Array<{ email: string; primary: boolean; verified: boolean }> = [
      { email: user.email, primary: true, verified: false },
    ];
    try {
      await ensureUserEmailsTable();
      const extra = await pool.query(
        "SELECT email, verified FROM user_emails WHERE user_id=$1 ORDER BY created_at",
        [user.id],
      );
      for (const r of extra.rows) {
        emails.push({ email: r.email as string, primary: false, verified: !!r.verified });
      }
    } catch {
      // Extra emails unavailable: the primary address alone is honest.
    }
    return reply.send({
      emails,
      verification,
    });
  });

  app.post("/api/v1/settings/emails", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const b = (req.body || {}) as { email?: string };
    const email = (b.email || "").trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return reply.code(400).send({ error: "a valid email address is required" });
    }
    if (email === (user.email || "").toLowerCase()) {
      return reply.code(400).send({ error: "this is already your primary email" });
    }
    await ensureUserEmailsTable();
    const dup = await pool.query(
      `SELECT 1 FROM users WHERE lower(email)=$1 AND id<>$2
        UNION SELECT 1 FROM user_emails WHERE lower(email)=$1`,
      [email, user.id],
    );
    if (dup.rows.length) {
      return reply.code(400).send({ error: "email already in use" });
    }
    try {
      const { rows } = await pool.query(
        "INSERT INTO user_emails (user_id, email) VALUES ($1,$2) RETURNING email, verified",
        [user.id, email],
      );
      // L5: adding an email to an account is a security-relevant change —
      // record it in the audit trail (CORE audit_log, repo_id null).
      await audit(user.id, "user.email.add", null, { email: rows[0].email });
      const { isSmtpConfigured } = await import("../mail");
      const verification = (await isSmtpConfigured()) ? "available" : "not_configured";
      return reply.send({
        ok: true,
        email: { email: rows[0].email, verified: false, primary: false },
        verification,
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return reply.code(400).send({ error: "email already in use" });
      }
      throw err;
    }
  });

  /* ---------------- SMTP + email notifications (ronde 6, P1-B) -------- */

  // Konfigurasi SMTP adalah pengaturan tingkat instance (bukan data repo
  // pengguna): hanya is_admin yang boleh membaca/mengubahnya. is_admin
  // TIDAK memberi hak atas repo orang lain (aturan ronde 4 tetap utuh) —
  // gerbang ini hanya soal server mail instance ini.
  async function requireSiteAdmin(req: FastifyRequest, reply: FastifyReply) {
    const user = await requireAuth(req, reply);
    if (!user) return null;
    if (!user.is_admin) {
      reply.code(403).send({ error: "only site admins can manage SMTP settings" });
      return null;
    }
    return user;
  }

  // Status jujur yang boleh dibaca semua pengguna login — tanpa kredensial:
  // dipakai UI untuk menyatakan email aktif atau belum, bukan mengklaim.
  app.get("/api/v1/settings/smtp/status", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { isSmtpConfigured, smtpConfigSource } = await import("../mail");
    return reply.send({ configured: await isSmtpConfigured(), source: await smtpConfigSource() });
  });

  app.get("/api/v1/settings/smtp", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireSiteAdmin(req, reply);
    if (!user) return;
    const { getSmtpConfig, publicSmtpConfig, smtpConfigSource } = await import("../mail");
    const cfg = await getSmtpConfig();
    const source = await smtpConfigSource();
    return reply.send({ ...publicSmtpConfig(cfg, source), editable: source !== "env" });
  });

  app.put("/api/v1/settings/smtp", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireSiteAdmin(req, reply);
    if (!user) return;
    const { getSmtpConfig, setSmtpConfig, smtpConfigSource } = await import("../mail");
    if ((await smtpConfigSource()) === "env") {
      return reply.code(409).send({ error: "SMTP is configured through environment variables (SMTP_HOST) — change it there, not in Settings" });
    }
    const b = (req.body || {}) as { host?: string; port?: number; secure?: boolean; username?: string; password?: string; from?: string };
    const host = (b.host || "").trim();
    if (!host) {
      await setSmtpConfig(null);
      return reply.send({ configured: false, source: "none" });
    }
    if (host.length > 253 || /\s/.test(host)) {
      return reply.code(400).send({ error: "host is not a valid hostname" });
    }
    const port = Number(b.port) || 587;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return reply.code(400).send({ error: "port must be 1–65535" });
    }
    const from = (b.from || "").trim() || "SB Git <noreply@localhost>";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}>?$/.test(from.replace(/^.*</, ""))) {
      return reply.code(400).send({ error: "from must be an email address, optionally as 'Name <email>'" });
    }
    const prev = await getSmtpConfig();
    // Password yang tidak dikirim = password lama dipertahankan (UI hanya
    // menampilkan has_password, tidak pernah nilai aslinya).
    const password = b.password !== undefined && b.password !== "" ? b.password : (prev?.password || "");
    await setSmtpConfig({
      host, port, secure: !!b.secure,
      username: (b.username || "").trim(), password, from,
    });
    await audit(user.id, "site.smtp.update", null, { host, port });
    return reply.send({ configured: true, source: "db", host, port, secure: !!b.secure, username: (b.username || "").trim(), from, has_password: password.length > 0, editable: true });
  });

  app.post("/api/v1/settings/smtp/test", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireSiteAdmin(req, reply);
    if (!user) return;
    const { getSmtpConfig, sendMailSmtp } = await import("../mail");
    const cfg = await getSmtpConfig();
    if (!cfg) {
      return reply.code(400).send({ error: "no SMTP server configured — set host/port in Settings → SMTP first" });
    }
    const b = (req.body || {}) as { to?: string };
    const to = ((b.to || "").trim() || user.email).toLowerCase();
    if (!EMAIL_RE.test(to)) {
      return reply.code(400).send({ error: "a valid recipient email is required" });
    }
    try {
      await sendMailSmtp(cfg, {
        to,
        subject: "[SB Git] Test email",
        text: "This is a test email from your SB Git instance. If you can read this, SMTP delivery works.\n",
      });
      return reply.send({ ok: true, to });
    } catch (err) {
      return reply.code(502).send({ error: `SMTP test failed: ${errMessage(err).slice(0, 300)}` });
    }
  });

  app.get("/api/v1/settings/notifications/email", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { getEmailPrefs, isSmtpConfigured, EMAIL_EVENTS } = await import("../mail");
    const prefs = await getEmailPrefs(user.id);
    return reply.send({
      email_enabled: prefs.email_enabled,
      events: prefs.events,
      smtp_configured: await isSmtpConfigured(),
      available_events: EMAIL_EVENTS,
    });
  });

  app.put("/api/v1/settings/notifications/email", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { setEmailPrefs, isSmtpConfigured, EMAIL_EVENTS } = await import("../mail");
    const b = (req.body || {}) as { email_enabled?: boolean; events?: Record<string, boolean> };
    if (b.email_enabled !== undefined && typeof b.email_enabled !== "boolean") {
      return reply.code(400).send({ error: "email_enabled must be a boolean" });
    }
    if (b.events !== undefined && (typeof b.events !== "object" || b.events === null || Array.isArray(b.events))) {
      return reply.code(400).send({ error: "events must be an object of event → boolean" });
    }
    const prefs = await setEmailPrefs(user.id, b);
    return reply.send({
      email_enabled: prefs.email_enabled,
      events: prefs.events,
      smtp_configured: await isSmtpConfigured(),
      available_events: EMAIL_EVENTS,
    });
  });

  app.get("/api/v1/settings/notifications/email/deliveries", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { rows } = await pool.query(
      `SELECT d.id, d.to_email, d.subject, d.status, d.error, d.created_at, n.title AS notification_title
         FROM email_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id
        WHERE d.user_id=$1 ORDER BY d.created_at DESC LIMIT 50`,
      [user.id],
    );
    return reply.send({ deliveries: rows });
  });

  /* ---------------- organisations (list) ---------------- */

  app.get("/api/v1/orgs", async (req: FastifyRequest, reply: FastifyReply) => {
    // The repos count must not leak private repos: anon viewers (and
    // logged-in non-members) see only the public-repo count; org members
    // see the full count. The members count is public (as on GitHub).
    const viewer = await authenticate(req);
    try {
      const r = await pool.query(
        `SELECT o.id, o.slug, o.name, o.description, o.created_at,
                (SELECT COUNT(*)::int FROM org_members m WHERE m.org_id=o.id) AS members,
                (SELECT COUNT(*)::int FROM repos rp WHERE rp.org_id=o.id
                   AND (rp.visibility='public'
                        OR EXISTS (SELECT 1 FROM org_members m2
                                   WHERE m2.org_id=o.id AND m2.user_id=$1))) AS repos
         FROM orgs o ORDER BY o.created_at DESC`,
        [viewer?.id || null],
      );
      return reply.send({ orgs: r.rows });
    } catch (e) {
      // Organisations table lives in the collab migration (002); if it
      // is not there yet, the list is honestly empty.
      if (/does not exist|relation .* does not exist/i.test(errMessage(e))) {
        return reply.send({ orgs: [] });
      }
      throw e;
    }
  });
}
