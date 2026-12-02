import * as crypto from "crypto";
import { execFile } from "child_process";
import type { FastifyRequest, FastifyReply } from "fastify";
import * as jwt from "jsonwebtoken";
import { pool } from "./db";
import { config } from "./env";

export type DbUser = {
  id: string;
  username: string;
  email: string;
  password_hash: string;
  bio: string | null;
  location: string | null;
  website: string | null;
  company: string | null;
  is_admin: boolean;
  use_noreply_email: boolean;
  totp_enabled: boolean;
  totp_secret: string | null;
  backup_codes: string[] | null;
  created_at: string;
  updated_at: string;
};

export function publicUser(u: DbUser): Record<string, unknown> {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    bio: u.bio,
    location: u.location,
    website: u.website,
    company: u.company,
    is_admin: u.is_admin,
    // RENDAH-3 (ronde 4): alamat noreply per pengguna + flag opt-in-nya.
    use_noreply_email: u.use_noreply_email ?? false,
    noreply_email: noreplyEmail(u),
    totp_enabled: u.totp_enabled,
    created_at: u.created_at,
  };
}

/**
 * Alamat noreply per pengguna (RENDAH-3, ronde 4), gaya GitHub:
 * `<id>+<username>@users.noreply.<host>` — host diambil dari
 * PUBLIC_URL (live: git.sbmedia.my.id → users.noreply.git.sbmedia.my.id).
 * Dipakai sebagai author_email commit via web/API bila pengguna
 * mengaktifkan use_noreply_email, dan untuk menutupi email asli di
 * respons GET commits bagi pengguna yang mengaktifkannya.
 */
export function noreplyEmail(user: { id: string; username: string }): string {
  return `${user.id}+${user.username}@users.noreply.${config.publicUrlHost}`;
}

/** Email yang dipakai sebagai author commit via web/API untuk pengguna ini. */
export function authorEmailFor(user: DbUser): string {
  return user.use_noreply_email ? noreplyEmail(user) : user.email;
}

export function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/** Run a command, resolving stdout (trimmed) or rejecting with stderr. */
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; maxBuffer?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      maxBuffer: opts.maxBuffer || 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || "").trim();
        reject(new Error(msg || err.message));
        return;
      }
      resolve(stdout);
    });
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

/** Like run(), but resolves even on non-zero exit, with code + output. */
export function runOk(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      maxBuffer: 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (err as { code?: number }).code || 1 : 0, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export function isValidUsername(name: string): boolean {
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(name) && name.length <= 39;
}

/**
 * Repository names are free-form: uppercase, digits-only, spaces,
 * unicode letters and ordinary punctuation are all fine (GitHub-style).
 * Still rejected: empty/whitespace-only, leading/trailing whitespace,
 * "/" or "\" (path separators), ".." anywhere, "." or ".." alone,
 * control characters, and "? # %" (they break URLs).
 */
export function isValidRepoName(name: string): boolean {
  if (name.length < 1 || name.length > 100) return false;
  if (name !== name.trim()) return false;
  if (name === "." || name === ".." || name.includes("..")) return false;
  if (/[/\\?#%]/.test(name)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(name)) return false;
  return true;
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Validasi path relatif satu file upload web (ronde 6, F-1: upload folder).
 * Klien mengirim path relatif di nama file multipart, mis. `src/app.js`
 * (dipilih lewat `webkitdirectory` / drag-and-drop folder). Normalisasi
 * backslash Windows jadi slash, lalu tolak: kosong, absolut (awalan `/`),
 * NUL, dan segmen kosong / `.` / `..` — jadi path tidak pernah lolos dari
 * folder target repo. Kembalikan path ternormalisasi, atau null bila
 * tidak valid. Satu segmen polos (`app.js`, upload lama) tetap lolos.
 */
export function cleanUploadRelPath(raw: string): string | null {
  const p = raw.replace(/\\/g, "/");
  if (!p || p.startsWith("/") || p.includes("\0")) return null;
  const segs = p.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === "..") return null;
  }
  return p;
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function findUserById(id: string): Promise<DbUser | null> {
  const r = await pool.query<DbUser>("SELECT * FROM users WHERE id=$1", [id]);
  return r.rows[0] || null;
}

export async function verifyPat(token: string): Promise<DbUser | null> {
  if (!token.startsWith("sbgit_pat_")) return null;
  const r = await pool.query<{ user_id: string; expires_at: string | null }>(
    "SELECT user_id, expires_at FROM personal_access_tokens WHERE token_hash=$1",
    [sha256(token)],
  );
  if (!r.rows[0]) return null;
  if (r.rows[0].expires_at && new Date(r.rows[0].expires_at) < new Date()) return null;
  await pool.query(
    "UPDATE personal_access_tokens SET last_used_at=NOW() WHERE token_hash=$1",
    [sha256(token)],
  ).catch(() => undefined);
  return findUserById(r.rows[0].user_id);
}

/** Authenticate a Bearer JWT or PAT. Returns null when unauthenticated. */
export async function authenticate(req: FastifyRequest): Promise<DbUser | null> {
  const h = req.headers.authorization || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  if (token.startsWith("sbgit_pat_")) return verifyPat(token);
  try {
    const payload = jwt.verify(token, config.adminJwtSecret) as { sub?: string; sid?: string; mfa?: boolean };
    if (!payload.sub || payload.mfa) return null;
    if (payload.sid) {
      const s = await pool.query("SELECT revoked FROM sessions WHERE id=$1", [payload.sid]);
      if (!s.rows[0] || s.rows[0].revoked) return null;
    }
    return findUserById(payload.sub);
  } catch {
    return null;
  }
}

/** Create a session row + signed JWT (7 days). */
export async function issueToken(
  user: DbUser,
  req: FastifyRequest,
): Promise<{ token: string; sessionId: string }> {
  const sessionId = crypto.randomUUID();
  const ip =
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    req.ip ||
    null;
  await pool.query(
    "INSERT INTO sessions (id, user_id, user_agent, ip, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '7 days')",
    [sessionId, user.id, (req.headers["user-agent"] as string) || null, ip],
  );
  const token = jwt.sign({ sub: user.id, sid: sessionId }, config.adminJwtSecret, {
    expiresIn: "7d",
  });
  return { token, sessionId };
}

export async function requireAuth(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<DbUser | null> {
  const user = await authenticate(req);
  if (!user) {
    reply.code(401).send({ error: "Authentication required" });
    return null;
  }
  return user;
}

/* ------------------------------------------------------------------ */
/* Repos + access control                                              */
/* ------------------------------------------------------------------ */

export type DbRepo = {
  id: string;
  owner_id: string;
  // Org ownership (migration 002_collab.sql). SELECT r.* already carries
  // these at runtime; declaring them lets the access helpers below use
  // them without a cast. NULL / 'user' for personal repos.
  org_id: string | null;
  owner_type: string;
  name: string;
  description: string | null;
  website: string | null;
  visibility: "public" | "private";
  default_branch: string;
  topics: string[];
  is_fork: boolean;
  forked_from: string | null;
  archived: boolean;
  // R-7 (parity/repo): repo template — bisa dipakai sebagai sumber
  // POST .../generate. Kolom ditambah migrasi 011.
  is_template: boolean;
  has_issues: boolean;
  has_projects: boolean;
  has_wiki: boolean;
  has_discussions: boolean;
  has_pages: boolean;
  created_at: string;
  updated_at: string;
  owner_username?: string;
};

export async function getRepo(owner: string, name: string): Promise<DbRepo | null> {
  // Namespace TUNGGAL user-vs-org (ronde 4, TINGGI-3): sebuah nama hanya
  // boleh dipakai satu username ATAU satu slug org, jadi kedua cabang
  // di bawah disjoint berdasarkan konstruksi (org_id IS NULL vs
  // terisi) — urutan personal-dulu di sini hanya urutan lookup, bukan
  // precedence yang diam-diam memenangkan satu pihak.
  // User-owned repos first — restricted to rows that are NOT org-owned,
  // so an org repo is never mis-resolved through its creator's username
  // (owner_id of an org repo is the user who created it, not the org).
  const r = await pool.query<DbRepo>(
    `SELECT r.*, u.username AS owner_username FROM repos r
     JOIN users u ON u.id = r.owner_id
     WHERE LOWER(u.username) = LOWER($1) AND r.name = $2 AND r.org_id IS NULL`,
    [owner, name],
  );
  if (r.rows[0]) return r.rows[0];
  // Org-owned fallback: owner_username is the org slug, so callers that
  // build disk paths from it (git clone, raw files, Pages) hit the right
  // directory (data/repos/<org-slug>/<repo>.git).
  const o = await pool.query<DbRepo>(
    `SELECT r.*, o.slug AS owner_username FROM repos r
     JOIN orgs o ON o.id = r.org_id
     WHERE LOWER(o.slug) = LOWER($1) AND r.name = $2`,
    [owner, name],
  );
  return o.rows[0] || null;
}

export async function getRepoById(id: string): Promise<DbRepo | null> {
  const r = await pool.query<DbRepo>(
    `SELECT r.*, COALESCE(o.slug, u.username) AS owner_username FROM repos r
     JOIN users u ON u.id = r.owner_id LEFT JOIN orgs o ON o.id = r.org_id WHERE r.id=$1`,
    [id],
  );
  return r.rows[0] || null;
}

export async function collaboratorRole(
  repoId: string,
  userId: string,
): Promise<string | null> {
  const r = await pool.query<{ role: string }>(
    "SELECT role FROM collaborators WHERE repo_id=$1 AND user_id=$2",
    [repoId, userId],
  );
  return r.rows[0]?.role || null;
}

const WRITE_ROLES = new Set(["Write", "Maintain", "Admin"]);

/* Org-derived roles, mirroring roleFor() in collab-shared.ts.
 * Duplicated here on purpose: util.ts is CORE and must not import
 * collab-shared, which owns its own pool/env. org_members owner ->
 * Admin, plain member -> baseline Read; team_repos (via team_members)
 * can only raise the role, never lower it below the member baseline.
 * Plain org members only ever get Read — Write+ comes from a team.
 * Returns null for personal repos (org_id NULL): callers keep the
 * legacy owner/collaborator path for those. */
const ORG_ROLE_RANK: Record<string, number> = {
  Read: 0,
  Triage: 1,
  Write: 2,
  Maintain: 3,
  Admin: 4,
};

export async function orgRoleFor(repo: DbRepo, userId: string): Promise<string | null> {
  if (!repo.org_id) return null;
  const m = await pool.query<{ role: string }>(
    "SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2",
    [repo.org_id, userId],
  );
  if (m.rows.length && m.rows[0].role === "owner") return "Admin";
  // KRITIS-2 (ronde 4, defensif): jalur tim HANYA berlaku bila baris
  // org_members masih ada — baris team_members yang tertinggal sesudah
  // anggota dikeluarkan dari org tidak boleh memberi akses.
  if (!m.rows.length) return null;
  const t = await pool.query<{ permission: string }>(
    `SELECT tr.permission FROM team_repos tr
       JOIN team_members tm ON tm.team_id = tr.team_id
      WHERE tr.repo_id=$1 AND tm.user_id=$2`,
    [repo.id, userId],
  );
  let best: string | null = "Read";
  for (const r of t.rows) {
    if (!best || ORG_ROLE_RANK[r.permission] > ORG_ROLE_RANK[best]) best = r.permission;
  }
  return best;
}

export function canReadRepo(user: DbUser | null, repo: DbRepo): boolean {
  // Synchronous, no DB access: covers public repos and the repo creator
  // (owner_id) only. Ronde 4, TINGGI-2: bypass site admin DIHAPUS —
  // GitHub.com tidak punya site admin yang berkuasa atas repo pengguna,
  // jadi is_admin tidak lagi memberi hak baca atas repo orang lain.
  // Org membership / team roles are NOT checked here — use
  // canReadRepoAsync for those (it falls back to orgRoleFor).
  // Callers that cannot hit the DB keep the old behaviour.
  // NOTE: owner_id grants read only for PERSONAL repos. For org repos
  // the creator is not automatically a reader — org access flows from
  // orgRoleFor / collaboratorRole in canReadRepoAsync.
  if (repo.visibility === "public") return true;
  if (!user) return false;
  if (!repo.org_id && user.id === repo.owner_id) return true;
  return false;
}

export async function canReadRepoAsync(
  user: DbUser | null,
  repo: DbRepo,
): Promise<boolean> {
  if (canReadRepo(user, repo)) return true;
  if (!user) return false;
  const role = await collaboratorRole(repo.id, user.id);
  if (role !== null) return true;
  // Org access: any org role (plain member = Read) grants read.
  return (await orgRoleFor(repo, user.id)) !== null;
}

export async function canWriteRepo(
  user: DbUser | null,
  repo: DbRepo,
): Promise<boolean> {
  if (!user) return false;
  // owner_id grants write only for PERSONAL repos (see canReadRepo);
  // org repos go through collaboratorRole / orgRoleFor below.
  // Ronde 4, TINGGI-2: bypass site admin DIHAPUS (lihat canReadRepo).
  if (!repo.org_id && user.id === repo.owner_id) return true;
  const role = await collaboratorRole(repo.id, user.id);
  if (role !== null && WRITE_ROLES.has(role)) return true;
  // Org access: Write only via a team (Write/Maintain/Admin); plain org
  // members are Read and must not pass this check.
  const orgRole = await orgRoleFor(repo, user.id);
  return orgRole !== null && WRITE_ROLES.has(orgRole);
}

export async function repoCounts(repoId: string): Promise<{
  stars: number; forks: number; watchers: number;
}> {
  const [s, f, w] = await Promise.all([
    pool.query("SELECT COUNT(*)::int AS n FROM stars WHERE repo_id=$1", [repoId]),
    pool.query("SELECT COUNT(*)::int AS n FROM repos WHERE forked_from=$1", [repoId]),
    pool.query("SELECT COUNT(*)::int AS n FROM watches WHERE repo_id=$1", [repoId]),
  ]);
  return { stars: s.rows[0].n, forks: f.rows[0].n, watchers: w.rows[0].n };
}

export async function audit(
  actorId: string | null,
  action: string,
  repoId: string | null,
  details: Record<string, unknown> = {},
): Promise<void> {
  await pool.query(
    "INSERT INTO audit_log (actor_id, action, repo_id, details) VALUES ($1,$2,$3,$4)",
    [actorId, action, repoId, JSON.stringify(details)],
  ).catch(() => undefined);
}

/* ------------------------------------------------------------------ */
/* TOTP (RFC 6238, SHA-1, 30 s step, ±1 window)                        */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totpAt(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
}

export function verifyTotp(secretBase32: string, code: string, window = 1): boolean {
  const secret = base32Decode(secretBase32);
  const step = Math.floor(Date.now() / 30000);
  const clean = code.replace(/\s+/g, "");
  for (let i = -window; i <= window; i++) {
    if (totpAt(secret, step + i) === clean) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

/** SSH key fingerprint: SHA256 of the decoded key blob, OpenSSH style. */
export function sshFingerprint(keyText: string): string | null {
  const parts = keyText.trim().split(/\s+/);
  if (parts.length < 2) return null;
  try {
    const blob = Buffer.from(parts[1], "base64");
    if (!blob.length) return null;
    return "SHA256:" + crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  } catch {
    return null;
  }
}

export function contentTypeFor(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    ico: "image/x-icon",
    pdf: "application/pdf",
    xml: "application/xml",
    woff: "font/woff",
    woff2: "font/woff2",
  };
  return map[ext] || "application/octet-stream";
}

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
