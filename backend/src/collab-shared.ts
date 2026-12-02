/**
 * SB Git — shared helpers for the COLLAB agent's routes.
 *
 * Owned by the collab agent. Kept separate from CORE's src/env.ts,
 * src/db.ts and src/git.ts so parallel work does not collide; it only
 * reads the same backend/.env and the same Postgres database.
 *
 * Assumptions about CORE's 001_init.sql (documented, not invented
 * silently): tables `users(id uuid, username text unique, email text
 * unique, password_hash text, bio/location/website/company text)`,
 * `repos(id uuid, owner_id uuid -> users, name text, description text,
 * visibility text, default_branch text, forked_from uuid, created_at,
 * updated_at, unique(owner_id, name))`, `collaborators(repo_id,
 * user_id, role text)`, `personal_access_tokens(id uuid, user_id,
 * name text, token_hash text, scopes text[], expires_at timestamptz)`.
 * Migration 002 adds `repos.org_id` / `repos.owner_type` when missing.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import * as jwt from "jsonwebtoken";
import { Pool } from "pg";
import type { FastifyRequest } from "fastify";

function execFileP(file: string, args: string[], opts: { cwd?: string; input?: string; timeout?: number; maxBuffer?: number; env?: Record<string, string | undefined> }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd: opts.cwd, timeout: opts.timeout, maxBuffer: opts.maxBuffer, env: opts.env }, (err, stdout, stderr) => {
      if (err) {
        const e = err as Error & { stdout?: string; stderr?: string };
        (e as unknown as { stdout?: string; stderr?: string }).stdout = String(stdout || "");
        (e as unknown as { stdout?: string; stderr?: string }).stderr = String(stderr || "");
        reject(e);
      } else resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
    if (opts.input !== undefined && child.stdin) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
  });
}
void promisify;

export function loadEnv(): void {
  const candidates = [
    path.join(__dirname, "..", ".env"),
    path.join(process.cwd(), ".env"),
    path.join(process.cwd(), "backend", ".env"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
    break;
  }
}

loadEnv();

function requireSecret(): string {
  const s = process.env.ADMIN_JWT_SECRET || "";
  if (!s || s.length < 32) {
    throw new Error("ADMIN_JWT_SECRET is missing or shorter than 32 characters");
  }
  return s;
}

export const config = {
  port: Number(process.env.PORT || 3001),
  host: process.env.HOST || "0.0.0.0",
  databaseUrl: process.env.DATABASE_URL || "",
  adminJwtSecret: requireSecret(),
  reposDir: path.resolve(
    process.env.REPOS_DIR || path.join(__dirname, "..", "..", "data", "repos"),
  ),
  publicUrl: (process.env.PUBLIC_URL || "http://127.0.0.1:3001").replace(/\/$/, ""),
  runnerToken: process.env.RUNNER_TOKEN || "",
  runnerWorkDir: process.env.RUNNER_WORK_DIR || path.join(require("os").tmpdir(), "sbgit-runner"),
  // Actions runner: cache store + artifact store (ronde 6). Default di
  // bawah data/ berdampingan dengan repos/; override via env supaya
  // E2E bisa menunjuk direktori throwaway. Key cache/artifacts tidak
  // pernah menyentuh repos/ atau database.
  actionsCacheDir: path.resolve(
    process.env.ACTIONS_CACHE_DIR || path.join(__dirname, "..", "..", "data", "actions-cache"),
  ),
  actionsArtifactsDir: path.resolve(
    process.env.ACTIONS_ARTIFACTS_DIR || path.join(__dirname, "..", "..", "data", "artifacts"),
  ),
};

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

export class ApiError extends Error {
  status: number;
  statusCode: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    // CORE's index.ts error handler reads err.statusCode; set both so
    // 401/403/404/409 from collab routes are not turned into 500s.
    this.statusCode = status;
  }
}
export const badRequest = (m: string) => new ApiError(400, m);
export const unauthorized = (m = "unauthorized") => new ApiError(401, m);
export const forbidden = (m = "forbidden") => new ApiError(403, m);
export const notFound = (m = "not found") => new ApiError(404, m);

export interface AuthUser {
  id: string;
  username: string;
  email: string;
}

export async function getUserById(id: string): Promise<AuthUser | null> {
  const { rows } = await pool.query(
    "SELECT id, username, email FROM users WHERE id = $1",
    [id],
  );
  return rows[0] || null;
}

export async function getUserByUsername(username: string): Promise<AuthUser | null> {
  const { rows } = await pool.query(
    "SELECT id, username, email FROM users WHERE lower(username) = lower($1)",
    [username],
  );
  return rows[0] || null;
}

/** Verify Bearer JWT (CORE auth) or PAT `sbgit_pat_<hex>` (sha256 lookup). */
export async function requireAuth(req: FastifyRequest): Promise<AuthUser> {
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/);
  if (!m) throw unauthorized("missing bearer token");
  const token = m[1];
  if (token.startsWith("sbgit_pat_")) {
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.email, t.expires_at, t.scopes
         FROM personal_access_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1`,
      [hash],
    );
    if (!rows.length) throw unauthorized("invalid personal access token");
    if (rows[0].expires_at && new Date(rows[0].expires_at).getTime() < Date.now()) {
      throw unauthorized("personal access token expired");
    }
    return { id: rows[0].id, username: rows[0].username, email: rows[0].email };
  }
  try {
    const payload = jwt.verify(token, config.adminJwtSecret) as jwt.JwtPayload;
    const sub = String(payload.sub || "");
    if (!sub) throw unauthorized("invalid token");
    if (payload.sid) {
      const s = await pool.query("SELECT revoked FROM sessions WHERE id=$1", [payload.sid]);
      if (!s.rows.length || s.rows[0].revoked) throw unauthorized("session revoked");
    }
    const user = await getUserById(sub);
    if (!user) throw unauthorized("unknown user");
    return user;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw unauthorized("invalid token");
  }
}

export async function optionalAuth(req: FastifyRequest): Promise<AuthUser | null> {
  try {
    return await requireAuth(req);
  } catch {
    return null;
  }
}

/**
 * Host untuk alamat noreply (RENDAH-3, ronde 4): dari PUBLIC_URL,
 * default host live git.sbmedia.my.id.
 */
export function noreplyHost(): string {
  try {
    if (config.publicUrl) return new URL(config.publicUrl).hostname.toLowerCase();
  } catch { /* pakai default */ }
  return "git.sbmedia.my.id";
}

/** Alamat noreply per pengguna, gaya GitHub: `<id>+<username>@users.noreply.<host>`. */
export function noreplyEmailFor(user: { id: string; username: string }): string {
  return `${user.id}+${user.username}@users.noreply.${noreplyHost()}`;
}

/**
 * Email author untuk commit via web/API (RENDAH-3): alamat noreply bila
 * pengguna mengaktifkan use_noreply_email, sonst email asli. Dipakai
 * jalur commit yang hanya punya AuthUser collab-shared (PR merge,
 * gist, wiki) — jalur CORE (repos.ts) memakai authorEmailFor() di
 * util.ts yang membaca flag dari baris DbUser.
 */
export async function authorEmailForUser(user: { id?: string; username: string; email: string }): Promise<string> {
  if (!user.id) return user.email;
  const { rows } = await pool.query(
    "SELECT use_noreply_email FROM users WHERE id=$1",
    [user.id],
  );
  return rows[0]?.use_noreply_email ? noreplyEmailFor(user as { id: string; username: string }) : user.email;
}

// ---------------------------------------------------------------- repos ---

export interface RepoRow {
  id: string;
  owner_id: string | null;
  org_id: string | null;
  owner_type: string;
  name: string;
  description: string | null;
  visibility: string;
  default_branch: string;
  archived: boolean;
  forked_from: string | null;
  created_at: string;
  updated_at: string;
  owner_name: string; // username or org slug
}

/**
 * Disk layout bare repo (Tim SB Git Lanjutan, ronde 3, item 4) —
 * cermin dari src/git.ts (file ini sengaja tidak mengimpor git.ts).
 *
 *   personal: <reposDir>/<owner>/<repo>.git
 *   org:      <reposDir>/orgs/<org>/<repo>.git
 *
 * Kompatibilitas mundur: repo org yang SUDAH ADA di live masih di path
 * lama. repoBarePath() di bawah adalah varian resolving: path baru
 * diutamakan, bila tidak ada, fallback ke path lama; bila keduanya
 * tidak ada, kembalikan path baru (target pembuatan). Tidak ada migrasi
 * otomatis massal — repo lama pindah ke skema baru secara malas saat
 * di-transfer (rename) atau dihapus-dibuat ulang.
 */
export const ORG_REPOS_SUBDIR = "orgs";

export function repoBarePath(ownerName: string, repoName: string, isOrg = false): string {
  if (!isOrg) return path.join(config.reposDir, ownerName, `${repoName}.git`);
  const next = path.join(config.reposDir, ORG_REPOS_SUBDIR, ownerName, `${repoName}.git`);
  if (fs.existsSync(next)) return next;
  const legacy = path.join(config.reposDir, ownerName, `${repoName}.git`);
  return fs.existsSync(legacy) ? legacy : next;
}

export async function resolveRepo(owner: string, name: string): Promise<RepoRow> {
  // Namespace TUNGGAL user-vs-org (ronde 4, TINGGI-3): sebuah nama hanya
  // boleh dipakai oleh satu username ATAU satu slug org — pembuatan org
  // menolak slug yang sudah dipakai username, signup menolak username
  // yang sudah dipakai slug org (plus trigger check_namespace_collision
  // di migrasi 008 sebagai backstop DB). Karena itu kedua cabang di
  // bawah DISJOINT berdasarkan konstruksi (org_id IS NULL vs org_id
  // terisi) dan urutan pencarian di sini bukan lagi urutan "personal
  // menang diam-diam atas org": nama yang sama tidak bisa dimiliki
  // kedua belah pihak, jadi cabang mana pun yang cocok adalah jawaban
  // yang benar. Personal dulu hanya urutan lookup, bukan precedence.
  let { rows } = await pool.query(
    `SELECT r.*, u.username AS owner_name
       FROM repos r JOIN users u ON u.id = r.owner_id
      WHERE lower(u.username) = lower($1) AND lower(r.name) = lower($2)
        AND r.org_id IS NULL`,
    [owner, name],
  );
  if (rows.length) return rows[0] as RepoRow;
  ({ rows } = await pool.query(
    `SELECT r.*, o.slug AS owner_name
       FROM repos r JOIN orgs o ON o.id = r.org_id
      WHERE lower(o.slug) = lower($1) AND lower(r.name) = lower($2)`,
    [owner, name],
  ));
  if (rows.length) return rows[0] as RepoRow;
  throw notFound(`repository not found: ${owner}/${name}`);
}

export const ROLE_RANK: Record<string, number> = {
  Read: 0,
  Triage: 1,
  Write: 2,
  Maintain: 3,
  Admin: 4,
};

/**
 * Per-repo Actions permission (repo_action_settings, migration 004).
 * No row yet = 'all' (the default for repos created before the setting
 * existed, and the GET endpoint's answer). Meanings — there is only a
 * local runner on this server, so 'local' behaves like 'all':
 *   'all' | 'local' — workflows may run; 'none' — Actions disabled.
 */
export async function actionsPermissions(repoId: string): Promise<string> {
  const { rows } = await pool.query(
    "SELECT permissions FROM repo_action_settings WHERE repo_id=$1",
    [repoId],
  );
  return rows.length ? (rows[0].permissions as string) : "all";
}

/** Throw 403 when Actions are disabled for the repo (permissions=none). */
export async function requireActionsEnabled(repoId: string): Promise<void> {
  if ((await actionsPermissions(repoId)) === "none") {
    throw forbidden("Actions are disabled for this repository (Settings → Actions → permissions is 'none')");
  }
}

/** Highest role the user has on this repo, or null (no access beyond public read). */
export async function roleFor(userId: string | null, repo: RepoRow): Promise<string | null> {
  if (!userId) return null;
  // Ronde 4, TINGGI-2: TIDAK ada lagi bypass site admin. GitHub.com
  // tidak punya site admin yang berkuasa atas repo pengguna — is_admin
  // di sini sengaja tidak dibaca sama sekali. Akun is_admin yang masih
  // ada di DB (mis. sisa seed lama) diperlakukan sebagai pengguna biasa.
  // Personal repos only: the creator (owner_id) is the owner and is
  // Admin. For org repos the creator is NOT automatically an Admin —
  // org access flows from org membership / team roles in the branch
  // below, so an org owner can revoke a former creator by removing
  // or demoting them (GitHub parity). A creator who still needs
  // access must be added explicitly as a collaborator or via a team.
  if (!repo.org_id && repo.owner_id === userId) return "Admin";
  if (repo.org_id) {
    const { rows } = await pool.query(
      "SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2",
      [repo.org_id, userId],
    );
    if (rows.length && rows[0].role === "owner") return "Admin";
    // KRITIS-2 (ronde 4, defensif): jalur tim HANYA berlaku bila baris
    // org_members masih ada. Baris team_members yang tertinggal sesudah
    // anggota dikeluarkan dari org (bug lama: DELETE member tidak
    // menghapus team_members) tidak boleh lagi memberi akses — query
    // di bawah hanya dijalankan bila pengguna masih anggota org.
    if (!rows.length) {
      // Bukan anggota org: lanjut ke collaborators di bawah (outside
      // collaborator eksplisit tetap sah seperti di GitHub; grant itu
      // dicabut saat anggota dikeluarkan — lihat orgs.ts DELETE member).
    } else {
      const t = await pool.query(
        `SELECT tr.permission FROM team_repos tr
            JOIN team_members tm ON tm.team_id = tr.team_id
           WHERE tr.repo_id = $1 AND tm.user_id = $2`,
        [repo.id, userId],
      );
      let best: string | null = "Read";
      for (const r of t.rows) {
        if (!best || ROLE_RANK[r.permission] > ROLE_RANK[best]) best = r.permission;
      }
      // Baris collaborator eksplisit JUGA berlaku untuk anggota org
      // (jalur migrasi 3b: pembuat repo org yang didemosi lalu diberi
      // Admin eksplisit — lihat settings.ts). Sebelum perbaikan ini
      // cabang anggota org langsung return di sini dan TIDAK PERNAH
      // membaca collaborators, sehingga Admin eksplisit itu mati di
      // semua route collab (requireRepoRole/requireRepoRoleOr404:
      // settings, webhooks, branch protection, dll. — pembuat
      // mendapat 404/403) padahal PATCH/DELETE repos.ts — yang memakai
      // collaboratorRole langsung — menerimanya. Ambil yang tertinggi
      // dari tim vs collaborator, sama seperti canReadRepoAsync/
      // canWriteRepo di util.ts yang selalu mengecek keduanya.
      // Pencabutan saat keluar org tetap berlaku: revokeOrgAccess
      // (orgs.ts) menghapus baris collaborators itu, jadi mantan
      // anggota tidak bisa memakai jalur ini lagi.
      const c = await pool.query(
        "SELECT role FROM collaborators WHERE repo_id = $1 AND user_id = $2",
        [repo.id, userId],
      );
      const collabRole = c.rows.length ? (c.rows[0].role as string) : null;
      if (collabRole && best && ROLE_RANK[collabRole] > ROLE_RANK[best]) best = collabRole;
      return best;
    }
  }
  const { rows } = await pool.query(
    "SELECT role FROM collaborators WHERE repo_id = $1 AND user_id = $2",
    [repo.id, userId],
  );
  return rows.length ? rows[0].role : null;
}

/**
 * Peran kasar viewer untuk UI (ronde 4, item 10 — field `viewer_role`
 * di respons detail repo dan detail org). Bukan rank akses halus
 * (Read/Triage/Write/...) dari roleFor(), melainkan kategori yang
 * dipakai frontend untuk menyembunyikan kontrol berbasis peran:
 *   "owner"        — pemilik repo personal, atau owner org pemilik repo
 *   "member"       — anggota org pemilik repo (bukan owner)
 *   "collaborator" — kolaborator eksplisit / anggota tim di luar org
 *   "reader"       — login dan bisa membaca repo publik tanpa peran lain
 *   null           — anon, atau tidak bisa membaca repo ini
 */
export async function viewerRoleFor(userId: string | null, repo: RepoRow): Promise<string | null> {
  if (!userId) return null;
  if (!repo.org_id && repo.owner_id === userId) return "owner";
  if (repo.org_id) {
    const { rows } = await pool.query(
      "SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2",
      [repo.org_id, userId],
    );
    if (rows.length) return rows[0].role === "owner" ? "owner" : "member";
  }
  const { rows } = await pool.query(
    "SELECT role FROM collaborators WHERE repo_id = $1 AND user_id = $2",
    [repo.id, userId],
  );
  if (rows.length) return "collaborator";
  if (repo.org_id) {
    // Anggota tim yang baris org_members-nya sudah tidak ada tidak
    // punya akses (KRITIS-2), jadi bukan collaborator di sini.
    return repo.visibility === "public" ? "reader" : null;
  }
  return repo.visibility === "public" ? "reader" : null;
}

/** Peran kasar viewer pada sebuah org (ronde 4, item 10): "owner" /
 * "member" bila anggota org, null bila bukan (termasuk anon). */
export async function viewerOrgRoleFor(userId: string | null, orgId: string): Promise<string | null> {
  if (!userId) return null;
  const { rows } = await pool.query(
    "SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2",
    [orgId, userId],
  );
  if (!rows.length) return null;
  return rows[0].role === "owner" ? "owner" : "member";
}

export async function requireRepoRead(
  req: FastifyRequest,
  owner: string,
  name: string,
): Promise<{ repo: RepoRow; user: AuthUser | null; role: string | null }> {
  const repo = await resolveRepo(owner, name);
  const user = await optionalAuth(req);
  const role = await roleFor(user ? user.id : null, repo);
  if (repo.visibility !== "public" && !role) throw notFound(`repository not found: ${owner}/${name}`);
  return { repo, user, role };
}

/** Authenticated user who can read the repo (public, or any role on a
 * private repo). GitHub lets any signed-in user who can see a public
 * repo open issues/PRs and comment; write-level actions stay gated. */
export async function requireRepoInteract(
  req: FastifyRequest,
  owner: string,
  name: string,
): Promise<{ repo: RepoRow; user: AuthUser; role: string | null }> {
  const user = await requireAuth(req);
  const repo = await resolveRepo(owner, name);
  const role = await roleFor(user.id, repo);
  if (repo.visibility !== "public" && !role) throw notFound(`repository not found: ${owner}/${name}`);
  return { repo, user, role };
}

export async function requireRepoRole(
  req: FastifyRequest,
  owner: string,
  name: string,
  minRole: string,
): Promise<{ repo: RepoRow; user: AuthUser; role: string }> {
  const user = await requireAuth(req);
  const repo = await resolveRepo(owner, name);
  const role = await roleFor(user.id, repo);
  // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a): pemanggil login
  // yang sama sekali tidak punya role pada repo PRIVAT mendapat 404,
  // bukan 403 — dulu selisih 404 (repo tak ada) vs 403 (repo privat ada)
  // mengonfirmasi keberadaan repo. 403 tetap dipakai bila pemanggil
  // SUDAH bisa membaca repo (repo publik, atau punya role tapi rank-nya
  // kurang): di sana keberadaan repo sudah sah diketahui, jadi 403
  // bukan oracle. Anon tidak sampai ke sini (requireAuth dulu → 401
  // baik repo ada maupun tidak, jadi tidak ada oracle untuk anon).
  if (!role && repo.visibility !== "public") {
    throw notFound(`repository not found: ${owner}/${name}`);
  }
  if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
    throw forbidden(`requires ${minRole} access on ${owner}/${name}`);
  }
  return { repo, user, role };
}

/**
 * Like requireRepoRole, but answers 404 (not 401/403) when the caller
 * lacks the required role — including anonymous callers on a public
 * repo. SB Git is a public product like GitHub: settings/admin data
 * must not leak its own existence to anyone who may not see it, so a
 * missing/insufficient role is indistinguishable from a missing repo.
 * Auth is deliberately optional here (optionalAuth, not requireAuth):
 * an anonymous request must get the same 404 as a signed-in
 * non-collaborator, never a 401 that confirms the repo exists.
 * Returns { repo, user, role }; role is never null on success.
 * Used by the Settings GET endpoints (all Admin-gated, see
 * backend/src/routes/settings.ts) and by other workers' admin reads.
 */
export async function requireRepoRoleOr404(
  req: FastifyRequest,
  owner: string,
  name: string,
  minRole: string,
): Promise<{ repo: RepoRow; user: AuthUser; role: string }> {
  const repo = await resolveRepo(owner, name);
  const user = await optionalAuth(req);
  const role = await roleFor(user ? user.id : null, repo);
  // roleFor returns null for an anonymous user, so a non-null role
  // implies a signed-in user; the check below narrows both.
  if (!user || !role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
    throw notFound(`repository not found: ${owner}/${name}`);
  }
  return { repo, user, role };
}

// ----------------------------------------------------------------- git ----

export async function git(
  args: string[],
  cwd?: string,
  opts: { input?: string; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    const res = await execFileP("git", args, {
      cwd,
      input: opts.input,
      timeout: opts.timeoutMs || 60000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
    const msg = (e.stderr || e.stdout || e.message || "git failed").trim();
    throw new ApiError(400, `git ${args[0]} failed: ${msg.split("\n").slice(0, 3).join(" ")}`);
  }
}

export async function gitOk(args: string[], cwd?: string): Promise<boolean> {
  try {
    await execFileP("git", args, { cwd, timeout: 15000, env: { ...process.env, LC_ALL: "C" } });
    return true;
  } catch {
    return false;
  }
}

export async function refExists(barePath: string, ref: string): Promise<boolean> {
  return gitOk(["rev-parse", "--verify", "--quiet", ref], barePath);
}

export async function refSha(barePath: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await git(["rev-parse", ref], barePath);
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function showFile(
  barePath: string,
  ref: string,
  filePath: string,
): Promise<string | null> {
  try {
    const { stdout } = await git(["show", `${ref}:${filePath}`], barePath);
    return stdout;
  } catch {
    return null;
  }
}

export async function listTreeFiles(
  barePath: string,
  ref: string,
  dirPrefix = "",
): Promise<string[]> {
  try {
    const { stdout } = await git(
      ["ls-tree", "-r", "--name-only", ref, "--", dirPrefix || "."],
      barePath,
    );
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Next per-repo sequential number (issues, PRs, discussions, vuln reports). */
export async function nextNumber(
  table: string,
  repoId: string,
  client?: { query: (t: string, v?: unknown[]) => Promise<{ rows: { n: number }[] }> },
): Promise<number> {
  const q = client || pool;
  const { rows } = await q.query(
    `SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${table} WHERE repo_id = $1`,
    [repoId],
  );
  return Number(rows[0].n);
}

export function parseMentions(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)@([A-Za-z0-9][A-Za-z0-9_-]{0,38})/g)) {
    out.add(m[1]);
  }
  return [...out];
}

// --------------------------------------------------------- notifications ---

export async function subscribe(userId: string, repoId: string, reason = "subscribed"): Promise<void> {
  await pool.query(
    `INSERT INTO notification_subscriptions (user_id, repo_id, reason, unsubscribed)
     VALUES ($1,$2,$3,false)
     ON CONFLICT (user_id, repo_id) DO UPDATE SET unsubscribed = false`,
    [userId, repoId, reason],
  );
}

export async function isSubscribed(userId: string, repoId: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT unsubscribed FROM notification_subscriptions WHERE user_id=$1 AND repo_id=$2",
    [userId, repoId],
  );
  return rows.length ? !rows[0].unsubscribed : false;
}

export interface NotifyInput {
  userId: string;
  repoId?: string | null;
  type: string;
  reason: string;
  title: string;
  url?: string | null;
  actorId?: string | null;
  refType?: string | null;
  refNumber?: number | null;
}

export async function notify(input: NotifyInput): Promise<void> {
  if (input.actorId && input.actorId === input.userId) return; // never notify self
  if (input.repoId) {
    const { rows } = await pool.query(
      "SELECT unsubscribed FROM notification_subscriptions WHERE user_id=$1 AND repo_id=$2",
      [input.userId, input.repoId],
    );
    if (rows.length && rows[0].unsubscribed) return;
  }
  const { rows: inserted } = await pool.query(
    `INSERT INTO notifications (user_id, repo_id, type, reason, title, url, actor_id, ref_type, ref_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [
      input.userId,
      input.repoId || null,
      input.type,
      input.reason,
      input.title,
      input.url || null,
      input.actorId || null,
      input.refType || null,
      input.refNumber || null,
    ],
  );
  // Email (ronde 6, P1-B): fire-and-forget — SMTP yang lambat/rusak tidak
  // boleh memblokir pembuatan issue/PR/komentar. deliverEmail... tidak
  // pernah throw; tanpa SMTP, percobaan tercatat skipped_no_smtp.
  const { deliverEmailForNotification } = await import("./mail");
  void deliverEmailForNotification({
    id: inserted[0].id as string,
    userId: input.userId,
    reason: input.reason,
    title: input.title,
    url: input.url || null,
  }).catch(() => undefined);
}

export async function notifyMentions(
  text: string,
  repo: RepoRow,
  actorId: string,
  url: string,
  refType: string,
  refNumber: number,
  title: string,
): Promise<void> {
  for (const name of parseMentions(text)) {
    const u = await getUserByUsername(name);
    if (u && u.id !== actorId) {
      await subscribe(u.id, repo.id, "mention");
      await notify({
        userId: u.id, repoId: repo.id, type: "mention", reason: "mention",
        title, url, actorId, refType, refNumber,
      });
    }
  }
}

/**
 * Beri tahu para watcher repo (level 'all') + pelanggan notifikasi repo
 * tentang issue/PR baru — perilaku GitHub untuk "Watching". Dipakai saat
 * issue/PR dibuat (ronde 6, P1-B — sebelumnya hanya assignee + mention
 * yang diberitahu, sehingga email "issue/PR baru di repo yang di-watch"
 * tidak punya pemicu). Aktor sendiri tidak diberitahu; notify() tetap
 * menghormati unsubscribe per repo.
 */
export async function notifyRepoWatchers(
  repo: RepoRow,
  actorId: string,
  n: { type: string; reason: string; title: string; url: string; refType: string; refNumber: number },
): Promise<void> {
  const { rows } = await pool.query(
    `SELECT user_id AS id FROM watches WHERE repo_id=$1 AND level='all'
      UNION
     SELECT user_id AS id FROM notification_subscriptions WHERE repo_id=$1 AND unsubscribed=false`,
    [repo.id],
  );
  for (const r of rows) {
    if (r.id === actorId) continue;
    await notify({
      userId: r.id as string, repoId: repo.id, type: n.type, reason: n.reason,
      title: n.title, url: n.url, actorId, refType: n.refType, refNumber: n.refNumber,
    });
  }
}

export async function logActivity(
  repoId: string | null,
  userId: string | null,
  type: string,
  title: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  await pool.query(
    "INSERT INTO activities (repo_id, user_id, type, title, payload) VALUES ($1,$2,$3,$4,$5)",
    [repoId, userId, type, title, payload],
  );
}

export async function auditLog(
  actorId: string | null,
  action: string,
  targetType: string,
  targetId: string | null,
  details: Record<string, unknown> = {},
  orgId: string | null = null,
  repoId: string | null = null,
): Promise<void> {
  // Collab audit trail (audit_log_collab, 002) — CORE's audit_log has a
  // different shape and is left untouched.
  await pool.query(
    `INSERT INTO audit_log_collab (org_id, repo_id, actor_id, action, target_type, target_id, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [orgId, repoId, actorId, action, targetType, targetId, details],
  );
}

// ------------------------------------------------------------- webhooks ----

export async function dispatchWebhooks(
  repoId: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const { rows } = await pool.query(
    "SELECT id, url, secret_enc, events, active FROM webhooks WHERE repo_id = $1 AND active = true",
    [repoId],
  );
  for (const hook of rows) {
    const events: string[] = hook.events || ["*"];
    if (!events.includes("*") && !events.includes(event)) continue;
    const body = JSON.stringify({ event, ...payload });
    let signature = "";
    if (hook.secret_enc) {
      try {
        const secret = decryptSecret(hook.secret_enc);
        signature =
          "sha256=" +
          crypto.createHmac("sha256", secret).update(body).digest("hex");
      } catch {
        signature = "";
      }
    }
    let status = 0;
    let respBody = "";
    let ok = false;
    try {
      const res = await fetch(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": event,
          "X-Hub-Signature-256": signature,
          "User-Agent": "SB-Git-Hookshot",
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      status = res.status;
      respBody = (await res.text()).slice(0, 2000);
      ok = res.ok;
    } catch (err) {
      respBody = String((err as Error).message || err).slice(0, 2000);
    }
    await pool.query(
      `INSERT INTO webhook_deliveries (webhook_id, event, payload, status_code, response_body, success)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [hook.id, event, payload, status || null, respBody, ok],
    );
  }
}

// -------------------------------------------------------------- secrets ----

/** AES-256-GCM, key = SHA-256(ADMIN_JWT_SECRET). Stored as base64(iv):base64(tag):base64(ciphertext). */
export function encryptSecret(plain: string): string {
  const key = crypto.createHash("sha256").update(config.adminJwtSecret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(stored: string): string {
  const [ivB64, tagB64, dataB64] = stored.split(":");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("malformed encrypted value");
  const key = crypto.createHash("sha256").update(config.adminJwtSecret).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** Mask every known secret value in a log line (replaced with ***). */
export function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join("***");
  }
  return out;
}

export function hmacSign(secret: string, body: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

export function escLike(s: string): string {
  return s.replace(/[%_\\]/g, (c) => "\\" + c);
}
