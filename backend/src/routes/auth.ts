import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import * as bcrypt from "bcryptjs";
import * as jwt from "jsonwebtoken";
import { pool } from "../db";
import { config } from "../env";
import {
  DbUser,
  authenticate,
  base32Encode,
  findUserById,
  isValidEmail,
  isValidUsername,
  issueToken,
  publicUser,
  requireAuth,
  runOk,
  sha256,
  sshFingerprint,
  verifyTotp,
} from "../util";

const AUTH_LIMIT = { config: { rateLimit: { max: config.rateLimitAuth } } } as never;

/** Extract a real GPG fingerprint with the `gpg` binary; fallback to a SHA-256 of the key text. */
async function gpgFingerprint(keyText: string): Promise<{ fingerprint: string; real: boolean }> {
  const tmp = path.join(os.tmpdir(), `sbgit-gpg-${process.pid}-${Date.now()}.asc`);
  try {
    fs.writeFileSync(tmp, keyText, { mode: 0o600 });
    const r = await runOk("gpg", ["--batch", "--show-keys", "--with-colons", tmp]);
    // --with-colons emits `fpr:::::::::<40 hex>:` (trailing colon!);
    // the old `$`-anchored pattern never matched, so every key fell
    // back to the SHA-256 digest instead of its real fingerprint.
    const m = r.stdout.match(/^fpr:+([0-9A-F]{40}):/m);
    if (m) return { fingerprint: m[1], real: true };
  } catch {
    /* fall through */
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  return {
    fingerprint: "SHA256:" + sha256(keyText.replace(/\s+/g, "")),
    real: false,
  };
}

export function registerAuthRoutes(app: FastifyInstance): void {
  /* ---------------- signup / login ---------------- */

  app.post("/api/v1/auth/signup", AUTH_LIMIT, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { username?: string; email?: string; password?: string };
    const username = (body.username || "").trim();
    const email = (body.email || "").trim().toLowerCase();
    const password = body.password || "";
    if (!isValidUsername(username)) {
      return reply.code(400).send({ error: "Invalid username: 1-39 chars, letters/digits/hyphens, must not start or end with a hyphen" });
    }
    if (!isValidEmail(email)) return reply.code(400).send({ error: "Invalid email" });
    if (password.length < 8) return reply.code(400).send({ error: "Password must be at least 8 characters" });
    const dup = await pool.query("SELECT 1 FROM users WHERE LOWER(username)=LOWER($1) OR LOWER(email)=LOWER($2)", [username, email]);
    if (dup.rows.length) return reply.code(400).send({ error: "Username or email already taken" });
    // TINGGI-3 (ronde 4): namespace tunggal user-vs-org — username
    // tidak boleh sama dengan slug org yang sudah ada (cek sebaliknya
    // ada di POST /orgs; trigger check_namespace_collision di migrasi
    // 008 adalah backstop DB).
    const orgClash = await pool.query("SELECT 1 FROM orgs WHERE lower(slug)=lower($1)", [username]);
    if (orgClash.rows.length) return reply.code(400).send({ error: "Username is already taken as an organisation name" });
    const hash = await bcrypt.hash(password, 12);
    const r = await pool.query<DbUser>(
      "INSERT INTO users (username, email, password_hash) VALUES ($1,$2,$3) RETURNING *",
      [username, email, hash],
    );
    const user = r.rows[0];
    const { token } = await issueToken(user, req);
    return reply.send({ token, user: publicUser(user) });
  });

  app.post("/api/v1/auth/login", AUTH_LIMIT, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { email?: string; username?: string; password?: string };
    const login = ((body.email || body.username) || "").trim();
    const password = body.password || "";
    if (!login || !password) return reply.code(400).send({ error: "Login and password are required" });
    const r = await pool.query<DbUser>(
      "SELECT * FROM users WHERE LOWER(email)=LOWER($1) OR LOWER(username)=LOWER($1)",
      [login],
    );
    const user = r.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return reply.code(401).send({ error: "Invalid login or password" });
    }
    if (user.totp_enabled) {
      const mfaToken = jwt.sign({ sub: user.id, mfa: true }, config.adminJwtSecret, { expiresIn: "5m" });
      return reply.send({ mfa_required: true, mfa_token: mfaToken });
    }
    const { token } = await issueToken(user, req);
    return reply.send({ token, user: publicUser(user) });
  });

  app.post("/api/v1/auth/mfa/challenge", AUTH_LIMIT, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { mfa_token?: string; code?: string };
    if (!body.mfa_token || !body.code) return reply.code(400).send({ error: "mfa_token and code are required" });
    let payload: { sub?: string; mfa?: boolean };
    try {
      payload = jwt.verify(body.mfa_token, config.adminJwtSecret) as { sub?: string; mfa?: boolean };
    } catch {
      return reply.code(401).send({ error: "Invalid or expired mfa_token" });
    }
    if (!payload.mfa || !payload.sub) return reply.code(401).send({ error: "Invalid mfa_token" });
    const user = await findUserById(payload.sub);
    if (!user) return reply.code(401).send({ error: "User not found" });
    const code = body.code.replace(/\s+/g, "");
    let ok = false;
    if (user.totp_secret && verifyTotp(user.totp_secret, code)) ok = true;
    if (!ok && (user.backup_codes || []).includes(sha256(code))) {
      ok = true;
      await pool.query(
        "UPDATE users SET backup_codes = array_remove(backup_codes, $2) WHERE id=$1",
        [user.id, sha256(code)],
      );
    }
    if (!ok) return reply.code(401).send({ error: "Invalid two-factor code" });
    const { token } = await issueToken(user, req);
    return reply.send({ token, user: publicUser(user) });
  });

  /* ---------------- me / profile / password ---------------- */

  app.get("/api/v1/auth/me", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    return reply.send({ user: publicUser(user) });
  });

  app.patch("/api/v1/auth/me", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { bio?: string; location?: string; website?: string; company?: string; use_noreply_email?: boolean };
    const r = await pool.query<DbUser>(
      `UPDATE users SET bio=COALESCE($2,bio), location=COALESCE($3,location),
       website=COALESCE($4,website), company=COALESCE($5,company),
       use_noreply_email=COALESCE($6,use_noreply_email), updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [user.id, body.bio ?? null, body.location ?? null, body.website ?? null, body.company ?? null, typeof body.use_noreply_email === "boolean" ? body.use_noreply_email : null],
    );
    return reply.send({ user: publicUser(r.rows[0]) });
  });

  app.post("/api/v1/auth/change-password", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { current_password?: string; new_password?: string };
    if (!body.current_password || !body.new_password) {
      return reply.code(400).send({ error: "current_password and new_password are required" });
    }
    if (body.new_password.length < 8) return reply.code(400).send({ error: "New password must be at least 8 characters" });
    if (!(await bcrypt.compare(body.current_password, user.password_hash))) {
      return reply.code(401).send({ error: "Current password is incorrect" });
    }
    const hash = await bcrypt.hash(body.new_password, 12);
    await pool.query("UPDATE users SET password_hash=$2, updated_at=NOW() WHERE id=$1", [user.id, hash]);
    // Revoke all other sessions so the password change takes effect everywhere.
    await pool.query("UPDATE sessions SET revoked=TRUE WHERE user_id=$1", [user.id]);
    return reply.send({ ok: true });
  });

  /* ---------------- personal access tokens ---------------- */

  app.post("/api/v1/auth/tokens", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { name?: string; scopes?: string[]; expires_at?: string };
    const name = (body.name || "").trim();
    if (!name) return reply.code(400).send({ error: "name is required" });
    const scopes = Array.isArray(body.scopes) && body.scopes.length ? body.scopes : ["repo"];
    // TINGGI-2 (ronde 4): scope generik "admin" DIHAPUS — GitHub tidak
    // punya scope admin serba-bisa; yang tersisa granular ala GitHub
    // (admin:org untuk kelola org, delete_repo untuk hapus repo).
    // Catatan: scope PAT saat ini hanya disimpan, belum ditegakkan
    // per-endpoint (sudah begitu sebelum ronde 4).
    const allowed = new Set(["repo", "issues", "admin:org", "delete_repo"]);
    for (const s of scopes) {
      if (!allowed.has(s)) return reply.code(400).send({ error: `Unknown scope: ${s}` });
    }
    const token = "sbgit_pat_" + crypto.randomBytes(16).toString("hex");
    const r = await pool.query(
      `INSERT INTO personal_access_tokens (user_id, name, token_hash, scopes, expires_at)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, name, scopes, expires_at, created_at`,
      [user.id, name, sha256(token), scopes, body.expires_at || null],
    );
    // The token value is returned exactly once, at creation.
    return reply.code(201).send({ ...r.rows[0], token });
  });

  app.get("/api/v1/auth/tokens", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const r = await pool.query(
      "SELECT id, name, scopes, expires_at, last_used_at, created_at FROM personal_access_tokens WHERE user_id=$1 ORDER BY created_at DESC",
      [user.id],
    );
    return reply.send({ tokens: r.rows });
  });

  app.delete("/api/v1/auth/tokens/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const r = await pool.query("DELETE FROM personal_access_tokens WHERE id=$1 AND user_id=$2", [id, user.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "Token not found" });
    return reply.send({ ok: true });
  });

  /* ---------------- SSH keys ---------------- */

  app.get("/api/v1/settings/ssh-keys", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const r = await pool.query(
      "SELECT id, title, key_text, fingerprint, created_at FROM ssh_keys WHERE user_id=$1 ORDER BY created_at DESC",
      [user.id],
    );
    return reply.send({ keys: r.rows });
  });

  app.post("/api/v1/settings/ssh-keys", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { title?: string; key?: string };
    const title = (body.title || "").trim();
    const key = (body.key || "").trim();
    if (!title || !key) return reply.code(400).send({ error: "title and key are required" });
    if (!/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519|sk-ecdsa-sha2-nistp256) /.test(key)) {
      return reply.code(400).send({ error: "Key does not look like a valid SSH public key" });
    }
    const fp = sshFingerprint(key);
    if (!fp) return reply.code(400).send({ error: "Could not parse SSH public key" });
    const r = await pool.query(
      "INSERT INTO ssh_keys (user_id, title, key_text, fingerprint) VALUES ($1,$2,$3,$4) RETURNING id, title, key_text, fingerprint, created_at",
      [user.id, title, key, fp],
    );
    return reply.code(201).send({ key: r.rows[0] });
  });

  app.delete("/api/v1/settings/ssh-keys/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const r = await pool.query("DELETE FROM ssh_keys WHERE id=$1 AND user_id=$2", [id, user.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "SSH key not found" });
    return reply.send({ ok: true });
  });

  /* ---------------- GPG keys ---------------- */

  app.get("/api/v1/settings/gpg-keys", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const r = await pool.query(
      "SELECT id, key_text, fingerprint, created_at FROM gpg_keys WHERE user_id=$1 ORDER BY created_at DESC",
      [user.id],
    );
    return reply.send({ keys: r.rows });
  });

  app.post("/api/v1/settings/gpg-keys", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { key?: string };
    const key = (body.key || "").trim();
    if (!key || !key.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
      return reply.code(400).send({ error: "key must be an armored PGP public key block" });
    }
    const { fingerprint } = await gpgFingerprint(key);
    const r = await pool.query(
      "INSERT INTO gpg_keys (user_id, key_text, fingerprint) VALUES ($1,$2,$3) RETURNING id, key_text, fingerprint, created_at",
      [user.id, key, fingerprint],
    );
    return reply.code(201).send({ key: r.rows[0] });
  });

  app.delete("/api/v1/settings/gpg-keys/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const r = await pool.query("DELETE FROM gpg_keys WHERE id=$1 AND user_id=$2", [id, user.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "GPG key not found" });
    return reply.send({ ok: true });
  });

  /* ---------------- 2FA (TOTP) ---------------- */

  app.post("/api/v1/auth/2fa/enroll", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    if (user.totp_enabled) return reply.code(400).send({ error: "Two-factor authentication is already enabled" });
    const secret = base32Encode(crypto.randomBytes(20));
    await pool.query("UPDATE users SET totp_secret=$2 WHERE id=$1", [user.id, secret]);
    const otpauthUrl = `otpauth://totp/SB%20Git:${encodeURIComponent(user.username)}?secret=${secret}&issuer=SB%20Git`;
    return reply.send({ secret, otpauth_url: otpauthUrl });
  });

  app.post("/api/v1/auth/2fa/verify", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { code?: string };
    if (!body.code) return reply.code(400).send({ error: "code is required" });
    if (!user.totp_secret) return reply.code(400).send({ error: "Enroll first: no TOTP secret on this account" });
    let ok = false;
    try {
      ok = verifyTotp(user.totp_secret, body.code);
    } catch {
      return reply.code(400).send({ error: "Invalid TOTP secret on this account; enroll again" });
    }
    if (!ok) return reply.code(401).send({ error: "Invalid two-factor code" });
    const codes = Array.from({ length: 10 }, () => crypto.randomBytes(4).toString("hex"));
    const hashed = codes.map((c) => sha256(c));
    await pool.query(
      "UPDATE users SET totp_enabled=TRUE, backup_codes=$2 WHERE id=$1",
      [user.id, hashed],
    );
    return reply.send({ ok: true, backup_codes: codes });
  });

  app.post("/api/v1/auth/2fa/disable", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { password?: string; code?: string };
    let ok = false;
    if (body.password && (await bcrypt.compare(body.password, user.password_hash))) ok = true;
    if (!ok && body.code && user.totp_secret) {
      try { ok = verifyTotp(user.totp_secret, body.code); } catch { ok = false; }
    }
    if (!ok) return reply.code(401).send({ error: "Password or two-factor code required to disable 2FA" });
    await pool.query(
      "UPDATE users SET totp_enabled=FALSE, totp_secret=NULL, backup_codes='{}' WHERE id=$1",
      [user.id],
    );
    return reply.send({ ok: true });
  });

  /* ---------------- sessions ---------------- */

  app.get("/api/v1/auth/sessions", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const r = await pool.query(
      "SELECT id, user_agent, ip, revoked, created_at, expires_at FROM sessions WHERE user_id=$1 ORDER BY created_at DESC",
      [user.id],
    );
    return reply.send({ sessions: r.rows });
  });

  app.delete("/api/v1/auth/sessions/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const r = await pool.query(
      "UPDATE sessions SET revoked=TRUE WHERE id=$1 AND user_id=$2 AND revoked=FALSE",
      [id, user.id],
    );
    if (!r.rowCount) return reply.code(404).send({ error: "Session not found" });
    return reply.send({ ok: true });
  });

  /* ---------------- OAuth apps (basic) ---------------- */

  app.get("/api/v1/settings/oauth-apps", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const r = await pool.query(
      "SELECT id, name, redirect_uri, client_id, created_at FROM oauth_apps WHERE owner_id=$1 ORDER BY created_at DESC",
      [user.id],
    );
    return reply.send({ apps: r.rows });
  });

  app.post("/api/v1/settings/oauth-apps", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { name?: string; redirect_uri?: string };
    const name = (body.name || "").trim();
    const redirectUri = (body.redirect_uri || "").trim();
    if (!name || !redirectUri) return reply.code(400).send({ error: "name and redirect_uri are required" });
    let redirect: URL;
    try {
      redirect = new URL(redirectUri);
    } catch {
      return reply.code(400).send({ error: "redirect_uri must be a valid URL" });
    }
    if (!/^https?:$/.test(redirect.protocol)) return reply.code(400).send({ error: "redirect_uri must use http or https" });
    const clientId = crypto.randomBytes(16).toString("hex");
    const clientSecret = crypto.randomBytes(32).toString("hex");
    const r = await pool.query(
      `INSERT INTO oauth_apps (owner_id, name, redirect_uri, client_id, client_secret_hash)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, name, redirect_uri, client_id, created_at`,
      [user.id, name, redirectUri, clientId, sha256(clientSecret)],
    );
    // client_secret is shown exactly once, at creation.
    return reply.code(201).send({ app: { ...r.rows[0], client_secret: clientSecret } });
  });

  app.delete("/api/v1/settings/oauth-apps/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const r = await pool.query("DELETE FROM oauth_apps WHERE id=$1 AND owner_id=$2", [id, user.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "OAuth app not found" });
    return reply.send({ ok: true });
  });

  // Authorize page: a real HTML form. Confirming issues a code and
  // redirects back to the app with ?code=...&state=...
  app.get("/api/v1/oauth/authorize", async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { client_id?: string; redirect_uri?: string; state?: string; response_type?: string };
    if (!q.client_id || !q.redirect_uri) {
      return reply.code(400).send({ error: "client_id and redirect_uri are required" });
    }
    const appRow = await pool.query(
      "SELECT id, name, redirect_uri FROM oauth_apps WHERE client_id=$1",
      [q.client_id],
    );
    if (!appRow.rows[0]) return reply.code(404).send({ error: "Unknown OAuth app" });
    if (appRow.rows[0].redirect_uri !== q.redirect_uri) {
      return reply.code(400).send({ error: "redirect_uri does not match the registered URI" });
    }
    const user = await authenticate(req);
    if (!user) {
      return reply.code(401).send({ error: "Sign in to SB Git first, then authorize this app" });
    }
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Authorize — SB Git</title></head><body style="font-family:sans-serif;max-width:480px;margin:64px auto">
<h1>Authorize ${escapeHtml(appRow.rows[0].name)}</h1>
<p>Signed in as <b>${escapeHtml(user.username)}</b>. This app will be able to act on your SB Git account with the scopes it requests.</p>
<form method="post" action="/api/v1/oauth/authorize">
<input type="hidden" name="client_id" value="${escapeHtml(q.client_id)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(q.redirect_uri)}">
<input type="hidden" name="state" value="${escapeHtml(q.state || "")}">
<input type="hidden" name="token" value="${escapeHtml((req.headers.authorization || "").replace(/^Bearer\s+/i, ""))}">
<button type="submit">Authorize</button></form></body></html>`;
    return reply.type("text/html; charset=utf-8").send(html);
  });

  app.post("/api/v1/oauth/authorize", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { client_id?: string; redirect_uri?: string; state?: string; token?: string };
    if (!body.client_id || !body.redirect_uri) return reply.code(400).send({ error: "client_id and redirect_uri are required" });
    // The token may arrive as a form field (from the authorize page) or a Bearer header.
    let user: DbUser | null = null;
    if (body.token) {
      const fakeReq = { headers: { authorization: `Bearer ${body.token}` } } as FastifyRequest;
      user = await authenticate(fakeReq);
    }
    if (!user) user = await authenticate(req);
    if (!user) return reply.code(401).send({ error: "Sign in to SB Git first" });
    const appRow = await pool.query(
      "SELECT id, redirect_uri FROM oauth_apps WHERE client_id=$1",
      [body.client_id],
    );
    if (!appRow.rows[0] || appRow.rows[0].redirect_uri !== body.redirect_uri) {
      return reply.code(400).send({ error: "Unknown app or redirect_uri mismatch" });
    }
    const code = crypto.randomBytes(24).toString("hex");
    await pool.query(
      `INSERT INTO oauth_codes (app_id, user_id, code_hash, redirect_uri, expires_at)
       VALUES ($1,$2,$3,$4,NOW() + INTERVAL '10 minutes')`,
      [appRow.rows[0].id, user.id, sha256(code), body.redirect_uri],
    );
    const url = new URL(body.redirect_uri);
    url.searchParams.set("code", code);
    if (body.state) url.searchParams.set("state", body.state);
    return reply.redirect(url.toString());
  });

  app.post("/api/v1/oauth/token", AUTH_LIMIT, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { client_id?: string; client_secret?: string; code?: string; redirect_uri?: string; grant_type?: string };
    if (body.grant_type && body.grant_type !== "authorization_code") {
      return reply.code(400).send({ error: "Unsupported grant_type" });
    }
    if (!body.client_id || !body.client_secret || !body.code || !body.redirect_uri) {
      return reply.code(400).send({ error: "client_id, client_secret, code and redirect_uri are required" });
    }
    const appRow = await pool.query(
      "SELECT id, client_secret_hash FROM oauth_apps WHERE client_id=$1",
      [body.client_id],
    );
    if (!appRow.rows[0] || appRow.rows[0].client_secret_hash !== sha256(body.client_secret)) {
      return reply.code(401).send({ error: "Invalid client credentials" });
    }
    const codeRow = await pool.query(
      "SELECT id, user_id, used, expires_at FROM oauth_codes WHERE app_id=$1 AND code_hash=$2 AND redirect_uri=$3",
      [appRow.rows[0].id, sha256(body.code), body.redirect_uri],
    );
    const row = codeRow.rows[0];
    if (!row || row.used || new Date(row.expires_at) < new Date()) {
      return reply.code(401).send({ error: "Invalid or expired authorization code" });
    }
    await pool.query("UPDATE oauth_codes SET used=TRUE WHERE id=$1", [row.id]);
    const user = await findUserById(row.user_id);
    if (!user) return reply.code(401).send({ error: "User not found" });
    const accessToken = jwt.sign(
      { sub: user.id, oauth_app: appRow.rows[0].id },
      config.adminJwtSecret,
      { expiresIn: "7d" },
    );
    return reply.send({ access_token: accessToken, token_type: "Bearer", expires_in: 604800 });
  });

  /* ---------------- third-party OAuth: not configured ---------------- */

  app.get("/api/v1/auth/google/url", async (_req, reply) => {
    return reply.code(501).send({ error: "Google OAuth is not configured on this SB Git instance" });
  });
  app.get("/api/v1/auth/github/url", async (_req, reply) => {
    return reply.code(501).send({ error: "GitHub OAuth is not configured on this SB Git instance" });
  });
  app.get("/api/v1/auth/google/callback", async (_req, reply) => {
    return reply.code(501).send({ error: "Google OAuth is not configured on this SB Git instance" });
  });
  app.get("/api/v1/auth/github/callback", async (_req, reply) => {
    return reply.code(501).send({ error: "GitHub OAuth is not configured on this SB Git instance" });
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
