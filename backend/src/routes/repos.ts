import * as dns from "dns";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { config } from "../env";
import { getPagesSettings } from "../pages-settings";
import { triggerPushRuns, triggerCreateRuns, type TriggerRepo } from "../actions-trigger";
import { runSecurityScansForPush } from "../security-scan";
import {
  GITIGNORE_TEMPLATES,
  LICENSE_TEXTS,
  blameFile,
  commitDiff,
  commitFilesPlumbing,
  compareRefs,
  createBareRepo,
  deleteBareRepo,
  detectLicense,
  ensurePagesMirrorRepo,
  headSha,
  initialCommit,
  installPreReceiveHook,
  languagesForRef,
  listBranches,
  listCommits,
  listTags,
  listTree,
  listTreeRecursive,
  listTreeWithLastCommits,
  readBlob,
  repoDiskPath,
  repoExistsOnDisk,
  resolveRef,
} from "../git";
import {
  DbRepo,
  audit,
  authenticate,
  authorEmailFor,
  canReadRepoAsync,
  canWriteRepo,
  cleanUploadRelPath,
  collaboratorRole,
  contentTypeFor,
  errMessage,
  getRepo,
  isValidRepoName,
  orgRoleFor,
  repoCounts,
  requireAuth,
  run,
  runOk,
} from "../util";

function repoJson(repo: DbRepo, counts: { stars: number; forks: number; watchers: number }, extra: Record<string, unknown> = {}) {
  return {
    id: repo.id,
    owner: repo.owner_username,
    name: repo.name,
    full_name: `${repo.owner_username}/${repo.name}`,
    description: repo.description,
    website: repo.website,
    visibility: repo.visibility,
    default_branch: repo.default_branch,
    topics: repo.topics,
    is_fork: repo.is_fork,
    forked_from: repo.forked_from,
    archived: repo.archived,
    // R-7 (parity/repo): repo template — bisa dipakai sebagai sumber
    // POST .../generate. Kolom ditambah migrasi 011.
    is_template: repo.is_template,
    has_issues: repo.has_issues,
    has_projects: repo.has_projects,
    has_wiki: repo.has_wiki,
    has_discussions: repo.has_discussions,
    has_pages: repo.has_pages,
    stars: counts.stars,
    forks: counts.forks,
    watchers: counts.watchers,
    clone_url: `${config.publicUrl || `http://127.0.0.1:${config.port}`}/${encodeURIComponent(repo.owner_username ?? "")}/${encodeURIComponent(repo.name)}.git`,
    created_at: repo.created_at,
    updated_at: repo.updated_at,
    ...extra,
  };
}

const MAX_UPLOAD_FILES = 100;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Minimal multi-part multipart/form-data parser. SB Git has no
 * @fastify/multipart dependency; the body arrives as a raw Buffer (see the
 * guarded content-type parser in registerRepoRoutes). Returns text fields
 * plus every file part, in order. Unlike the single-file parser in
 * releases.ts, this one walks all parts delimited by CRLF + boundary.
 */
function parseMultipartMulti(
  body: Buffer,
  contentType: string,
): { fields: Record<string, string>; files: Array<{ filename: string; contentType: string; data: Buffer }> } {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) throw new Error("multipart boundary missing");
  const boundary = `--${(m[1] || m[2]).trim()}`;
  const fields: Record<string, string> = {};
  const files: Array<{ filename: string; contentType: string; data: Buffer }> = [];
  let pos = body.indexOf(Buffer.from(boundary));
  if (pos < 0) return { fields, files };
  for (;;) {
    pos += boundary.length;
    // Closing delimiter "--" ends the body.
    if (body[pos] === 45 && body[pos + 1] === 45) break;
    if (body[pos] === 13 && body[pos + 1] === 10) pos += 2;
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), pos);
    if (headerEnd < 0) break;
    const headers = body.subarray(pos, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    // Next part starts at CRLF + boundary (the closing delimiter too).
    let dataEnd = body.indexOf(Buffer.from(`\r\n${boundary}`), dataStart);
    if (dataEnd < 0) dataEnd = body.length;
    const data = body.subarray(dataStart, dataEnd);
    const nameM = headers.match(/name="([^"]+)"/);
    const fnM = headers.match(/filename="([^"]*)"/) || headers.match(/filename=([^;\r\n]+)/);
    const ctM = headers.match(/Content-Type:\s*([^\r\n]+)/i);
    if (nameM && fnM) {
      files.push({
        filename: fnM[1],
        contentType: ctM ? ctM[1].trim() : "application/octet-stream",
        data: Buffer.from(data),
      });
    } else if (nameM) {
      fields[nameM[1]] = data.toString("utf8");
    }
    if (dataEnd >= body.length) break;
    pos = dataEnd + 2; // skip the CRLF that precedes the next boundary
  }
  return { fields, files };
}

async function loadRepoOr404(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<{ repo: DbRepo; user: Awaited<ReturnType<typeof authenticate>> } | null> {
  const { owner, repo: repoName } = req.params as { owner: string; repo: string };
  const repo = await getRepo(owner, repoName);
  if (!repo) {
    reply.code(404).send({ error: "Repository not found" });
    return null;
  }
  const user = await authenticate(req);
  if (!(await canReadRepoAsync(user, repo))) {
    // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a): pemanggil
    // yang tidak berhak membaca repo — anon maupun login — mendapat 404
    // yang sama persis dengan repo yang memang tidak ada, bukan 401/403.
    // Selisih status itu sendiri adalah oracle: dari 401/403 penyerang
    // bisa memastikan repo privat itu ada hanya dengan menebak nama.
    // Ini menyamakan jalur CORE dengan jalur collab yang sudah benar
    // (requireRepoRead / requireRepoRoleOr404 di collab-shared.ts).
    // Siapa yang berhak baca TIDAK berubah (canReadRepoAsync) — hanya
    // status yang dikembalikan. 403 tetap dipakai di bawah, setelah
    // loadRepoOr404 lolos, untuk aksi yang butuh lebih dari sekadar baca
    // (mis. pin/branch/tag): di sana keberadaan repo sudah sah diketahui
    // pemanggil, jadi 403 tidak lagi menjadi oracle.
    reply.code(404).send({ error: "Repository not found" });
    return null;
  }
  return { repo, user };
}

/**
 * Peran kasar viewer untuk UI (ronde 4, item 10 — field `viewer_role`).
 * Cermin dari viewerRoleFor() di collab-shared.ts, diduplikasi di sini
 * dengan sengaja memakai pool CORE (util.ts juga menduplikasi
 * orgRoleFor dengan alasan yang sama: CORE tidak mengimpor
 * collab-shared). Kategori: owner / member / collaborator / reader /
 * null — lihat viewerRoleFor() untuk definisinya.
 */
async function viewerRoleForRepo(userId: string | null, repo: DbRepo): Promise<string | null> {
  if (!userId) return null;
  if (!repo.org_id && repo.owner_id === userId) return "owner";
  if (repo.org_id) {
    const m = await pool.query(
      "SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2",
      [repo.org_id, userId],
    );
    if (m.rows.length) return m.rows[0].role === "owner" ? "owner" : "member";
  }
  const c = await pool.query(
    "SELECT 1 FROM collaborators WHERE repo_id=$1 AND user_id=$2",
    [repo.id, userId],
  );
  if (c.rows.length) return "collaborator";
  return repo.visibility === "public" ? "reader" : null;
}

/**
 * RENDAH-3 (ronde 4): tutupi email asli di respons commit bagi pengguna
 * yang mengaktifkan use_noreply_email — author/committer_email mereka
 * diganti alamat noreply. Riwayat git tidak ditulis ulang; yang
 * ditutupi hanya tampilannya di API. Commit baru dari pengguna itu
 * sudah memakai alamat noreply sejak dibuat (authorEmailFor).
 */
async function maskCommitEmails<T extends { author_email: string; committer_email: string }>(
  commits: T[],
): Promise<T[]> {
  if (!commits.length) return commits;
  const emails = [...new Set(commits.flatMap((c) => [c.author_email, c.committer_email]).filter(Boolean))];
  if (!emails.length) return commits;
  const { noreplyEmail } = await import("../util");
  const r = await pool.query(
    "SELECT id, username, email FROM users WHERE use_noreply_email=TRUE AND lower(email)=ANY($1::text[])",
    [emails.map((e) => e.toLowerCase())],
  );
  if (!r.rows.length) return commits;
  const byEmail = new Map<string, string>();
  for (const u of r.rows) byEmail.set(String(u.email).toLowerCase(), noreplyEmail(u));
  return commits.map((c) => ({
    ...c,
    author_email: byEmail.get(c.author_email.toLowerCase()) || c.author_email,
    committer_email: byEmail.get(c.committer_email.toLowerCase()) || c.committer_email,
  }));
}

async function openCounts(repo: DbRepo): Promise<{ issues: number; prs: number }> {
  // Issues/PRs tables are created by the collab migration (002). Until
  // then these counts are honestly 0 rather than an error.
  let issues = 0;
  let prs = 0;
  try {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM issues WHERE repo_id=$1 AND state='open'", [repo.id]);
    issues = r.rows[0].n;
  } catch { /* table not present yet */ }
  try {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM pull_requests WHERE repo_id=$1 AND state='open'", [repo.id]);
    prs = r.rows[0].n;
  } catch { /* table not present yet */ }
  return { issues, prs };
}

/** Reject private/loopback/link-local hosts (literal or via DNS) for repo import. */
async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Only http(s) URLs can be imported");
  }
  const host = url.hostname;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Import from a private host is not allowed");
  }
  if (net.isIP(host)) {
    if (net.isIP(host) === 4) {
      const [a, b] = host.split(".").map(Number);
      if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 0) {
        throw new Error("Import from a private IP is not allowed");
      }
    } else {
      if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
        throw new Error("Import from a private IP is not allowed");
      }
    }
    return url;
  }
  const addrs = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err) reject(new Error(`Cannot resolve host: ${host}`));
      else resolve(addresses);
    });
  });
  for (const a of addrs) {
    if (net.isIP(a.address) === 4) {
      const [x, y] = a.address.split(".").map(Number);
      if (x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) {
        throw new Error("Import target resolves to a private IP");
      }
    } else if (a.address === "::1" || a.address.startsWith("fc") || a.address.startsWith("fd")) {
      throw new Error("Import target resolves to a private IP");
    }
  }
  return url;
}

/** Redact any credentials embedded in a URL before logging or errors. */
export function redactUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "***";
    }
    return u.toString();
  } catch {
    return "[invalid URL]";
  }
}

/**
 * R-8 (parity/repo): repo yang diarsipkan read-only. Dipakai semua
 * endpoint tulis di file ini (branch/tag, commit web, upload) — push
 * git ditolak di tempat lain (pre-receive hook, git-hook.ts). Pesan
 * sama persis dengan yang dipakai hook, supaya UI/API/CLI konsisten.
 * Mengembalikan true bila sudah membalas (panggil dengan `if (...) return;`).
 */
function rejectIfArchived(repo: DbRepo, reply: FastifyReply): boolean {
  if (!repo.archived) return false;
  reply.code(403).send({
    error:
      "This repository has been archived. You can still view it, but you cannot push or make changes. Unarchive it in Settings to resume work.",
  });
  return true;
}

/**
 * Bar Admin yang sama untuk PATCH/DELETE/archive/unarchive (diduplikasi
 * di PATCH dan DELETE sebelum refactor ini): site admin TIDAK dihitung
 * (ronde 4, TINGGI-2), owner personal dihitung, repo org butuh peran
 * Admin org atau baris collaborator Admin eksplisit (integrasi 3b).
 */
async function isRepoAdminFor(user: { id: string }, repo: DbRepo): Promise<boolean> {
  if (repo.org_id) {
    return (
      (await orgRoleFor(repo, user.id)) === "Admin" ||
      (await collaboratorRole(repo.id, user.id)) === "Admin"
    );
  }
  return user.id === repo.owner_id;
}

/**
 * R-7 (parity/repo): salin ISI default branch template ke bare repo baru
 * sebagai SATU commit awal ("Initial commit") — tanpa riwayat template,
 * seperti GitHub generate. Bit executable dan symlink dipertahankan
 * (mode 100755 / 120000); file lain 100644. Implementasi plumbing
 * (temp index + hash-object + commit-tree) mengikuti pola
 * commitFilesPlumbing di git.ts — repo baru di sini TIDAK boleh
 * disentuh git.ts (di luar cakupan tim ini), jadi polanya diduplikasi
 * di sini dengan sengaja. Template kosong (tanpa commit) tidak
 * memanggil fungsi ini — repo baru dibiarkan kosong.
 */
async function copyTemplateContent(
  srcBarePath: string,
  branch: string,
  dstBarePath: string,
  authorName: string,
  authorEmail: string,
): Promise<string> {
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "sbgit-generate-"));
  const tmpIndex = path.join(
    require("os").tmpdir(),
    `sbgit-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex, GIT_DIR: dstBarePath };
  try {
    const clone = await runOk("git", ["clone", "--quiet", srcBarePath, tmp]);
    if (clone.code !== 0) throw new Error(`Template checkout failed: ${clone.stderr.split("\n")[0]}`);
    fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
    // Kumpulkan semua file worktree (rekursif), relatif terhadap tmp.
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(tmp);
    if (!files.length) return "";
    await run("git", ["read-tree", "--empty"], { env });
    for (const full of files) {
      const rel = path.relative(tmp, full).split(path.sep).join("/");
      const st = fs.lstatSync(full);
      let mode = "100644";
      let content: Buffer | string;
      if (st.isSymbolicLink()) {
        mode = "120000";
        content = fs.readlinkSync(full);
      } else {
        if (st.mode & 0o111) mode = "100755";
        content = fs.readFileSync(full);
      }
      const hash = (await run("git", ["hash-object", "-w", "--stdin"], { env, input: content })).trim();
      await run("git", ["update-index", "--add", "--cacheinfo", mode, hash, rel], { env });
    }
    const tree = (await run("git", ["write-tree"], { env })).trim();
    const commitSha = (await run("git", ["commit-tree", tree, "-m", "Initial commit"], {
      env: {
        ...env,
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_COMMITTER_NAME: authorName,
        GIT_COMMITTER_EMAIL: authorEmail,
      },
    })).trim();
    await run("git", ["update-ref", `refs/heads/${branch}`, commitSha], { env });
    await run("git", ["--git-dir", dstBarePath, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    return commitSha;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    try { fs.unlinkSync(tmpIndex); } catch { /* ignore */ }
  }
}

export function registerRepoRoutes(app: FastifyInstance): void {
  // File uploads arrive as raw multipart buffers (parsed manually in
  // parseMultipartMulti below). Same guarded registration as releases.ts
  // so the parser exists whichever route module loads first.
  if (!(app as unknown as { _sbgitRawParser?: boolean })._sbgitRawParser) {
    (app as unknown as { _sbgitRawParser?: boolean })._sbgitRawParser = true;
    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    app.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  }

  /* ---------------- create / list / get / patch / delete ---------------- */

  app.post("/api/v1/repos", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as {
      name?: string; description?: string; website?: string;
      visibility?: string; init_readme?: boolean; gitignore?: string; license?: string;
      // R-7 (parity/repo): buat repo langsung sebagai template.
      is_template?: boolean;
    };
    const name = (body.name || "").trim();
    if (!isValidRepoName(name)) {
      return reply.code(400).send({ error: "Invalid repo name: 1–100 characters; no / \\ ? # %, no .., no leading or trailing spaces" });
    }
    const visibility = body.visibility === "private" ? "private" : "public";
    const isTemplate = body.is_template === true;
    const dup = await pool.query(
      "SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2)",
      [user.id, name],
    );
    if (dup.rows.length) return reply.code(400).send({ error: "A repository with this name already exists" });

    const barePath = await createBareRepo(user.username, name);
    try {
      const r = await pool.query<DbRepo>(
        `INSERT INTO repos (owner_id, name, description, website, visibility, is_template)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [user.id, name, body.description || null, body.website || null, visibility, isTemplate],
      );
      const repo = { ...r.rows[0], owner_username: user.username };
      const files: Array<{ path: string; content: string; mode: "create" }> = [];
      if (body.init_readme) {
        files.push({
          path: "README.md",
          content: `# ${name}\n\n${body.description || ""}\n`,
          mode: "create",
        });
      }
      if (body.gitignore && GITIGNORE_TEMPLATES[body.gitignore]) {
        files.push({ path: ".gitignore", content: GITIGNORE_TEMPLATES[body.gitignore], mode: "create" });
      }
      if (body.license && LICENSE_TEXTS[body.license]) {
        files.push({
          path: "LICENSE",
          content: LICENSE_TEXTS[body.license](String(new Date().getFullYear()), user.username),
          mode: "create",
        });
      }
      if (files.length) {
        await initialCommit(barePath, files, user.username, authorEmailFor(user));
      }
      await audit(user.id, "repo.create", repo.id, { name });
      return reply.code(201).send({ repo: repoJson(repo, { stars: 0, forks: 0, watchers: 0 }) });
    } catch (e) {
      await deleteBareRepo(user.username, name).catch(() => undefined);
      throw e;
    }
  });

  app.get("/api/v1/repos", async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { q?: string; sort?: string; visibility?: string; owner?: string; limit?: string; offset?: string };
    const user = await authenticate(req);
    const sort = q.sort || "updated";
    const limit = Math.min(Math.max(Number(q.limit || 30) || 30, 1), 100);
    const offset = Math.max(Number(q.offset || 0) || 0, 0);
    const where: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    if (q.q) {
      where.push(`(r.name ILIKE $${i} OR COALESCE(r.description,'') ILIKE $${i})`);
      params.push(`%${q.q}%`);
      i++;
    }
    if (q.visibility === "public" || q.visibility === "private") {
      where.push(`r.visibility = $${i}`);
      params.push(q.visibility);
      i++;
    }
    if (q.owner) {
      // Matches a personal owner's username OR an org slug, so
      // ?owner=<org-slug> lists that org's repos (o.slug is NULL for
      // personal repos, and LOWER(NULL) never matches).
      where.push(`(LOWER(u.username) = LOWER($${i}) OR LOWER(o.slug) = LOWER($${i}))`);
      params.push(q.owner);
      i++;
    }
    // Private repos are only visible to their owner / collaborators /
    // org members / team members. Ronde 4, TINGGI-2: bypass site admin
    // DIHAPUS (tidak ada lagi `$is_admin::boolean` di klausa ini).
    // KRITIS-2: jalur tim mensyaratkan baris org_members masih ada —
    // baris team_members yatim tidak boleh memunculkan repo di list.
    if (user) {
      where.push(`(r.visibility='public' OR r.owner_id=$${i} OR EXISTS (SELECT 1 FROM collaborators c WHERE c.repo_id=r.id AND c.user_id=$${i}) OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=r.org_id AND om.user_id=$${i}) OR EXISTS (SELECT 1 FROM team_repos tr JOIN team_members tm ON tm.team_id=tr.team_id WHERE tr.repo_id=r.id AND tm.user_id=$${i} AND EXISTS (SELECT 1 FROM org_members om2 WHERE om2.org_id=r.org_id AND om2.user_id=$${i})))`);
      params.push(user.id);
      i += 1;
    } else {
      where.push(`r.visibility='public'`);
    }
    const order =
      sort === "stars"
        ? "stars DESC, r.updated_at DESC"
        : sort === "name"
          ? "r.name ASC"
          : "r.updated_at DESC";
    const rows = await pool.query(
      `SELECT r.*, COALESCE(o.slug, u.username) AS owner_username,
              (SELECT COUNT(*)::int FROM stars s WHERE s.repo_id=r.id) AS stars,
              (SELECT COUNT(*)::int FROM repos f WHERE f.forked_from=r.id) AS forks,
              (SELECT COUNT(*)::int FROM watches w WHERE w.repo_id=r.id) AS watchers
       FROM repos r JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY ${order} LIMIT $${i} OFFSET $${i + 1}`,
      [...params, limit, offset],
    );
    return reply.send({
      repos: rows.rows.map((r) =>
        repoJson(r as DbRepo, { stars: r.stars, forks: r.forks, watchers: r.watchers }),
      ),
      total: rows.rows.length,
      limit,
      offset,
    });
  });

  app.get("/api/v1/repos/:owner/:repo", async (req: FastifyRequest, reply: FastifyReply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { repo, user } = loaded;
    const counts = await repoCounts(repo.id);
    const open = await openCounts(repo);
    let languages: Record<string, number> = {};
    let license: string | null = null;
    const barePath = repoDiskPath(repo.owner_username!, repo.name, !!repo.org_id);
    if (fs.existsSync(barePath)) {
      try {
        const sha = await headSha(barePath);
        if (sha) {
          languages = await languagesForRef(barePath, sha);
          license = await detectLicense(barePath, sha);
        }
      } catch { /* empty repo */ }
    }
    const starred = user
      ? (await pool.query("SELECT 1 FROM stars WHERE user_id=$1 AND repo_id=$2", [user.id, repo.id])).rows.length > 0
      : false;
    const watched = user
      ? (await pool.query("SELECT 1 FROM watches WHERE user_id=$1 AND repo_id=$2", [user.id, repo.id])).rows.length > 0
      : false;
    const pinned = user
      ? (await pool.query("SELECT 1 FROM pins WHERE user_id=$1 AND repo_id=$2", [user.id, repo.id])).rows.length > 0
      : false;
    // Item 10 (ronde 4): peran kasar viewer untuk UI (owner / member /
    // collaborator / reader / null) — nama field persis `viewer_role`.
    const viewer_role = await viewerRoleForRepo(user ? user.id : null, repo);
    return reply.send({
      repo: repoJson(repo, counts, {
        languages,
        license,
        issues_open: open.issues,
        prs_open: open.prs,
        starred,
        watched,
        pinned,
        viewer_role,
      }),
    });
  });

  app.patch("/api/v1/repos/:owner/:repo", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    // Admin bar: site admin, the repo owner (personal repos only), or
    // an org Admin (org owner or a team with Admin permission). For org
    // repos the creator (owner_id) is NOT automatically an Admin — on
    // GitHub a creator without an org role is not a repo admin, and an
    // org owner must be able to revoke a former creator's access.
    // (Keputusan lama yang mempertahankan creator sebagai Admin dicabut
    // 2026-12-02: audit live menunjukkan 0 repo org, jadi tidak ada
    // regresi untuk repo yang sudah ada. Pembuat yang masih butuh
    // akses harus ditambahkan eksplisit sebagai collaborator atau
    // via team — lihat settings.ts.)
    // INTEGRASI 3b (2026-12-02): baris collaborator eksplisit JUGA
    // memberi Admin — orgRoleFor hanya membaca org_members + team_repos,
    // jadi tanpa ini jalur migrasi 3b ("tambah creator sebagai
    // collaborator Admin") mati untuk PATCH/DELETE. roleFor di
    // collab-shared.ts sudah mencakup collaborators; bar ini
    // menyamakannya. (Lihat isRepoAdminFor di atas.)
    // Ronde 4, TINGGI-2: bypass site admin DIHAPUS — is_admin tidak lagi
    // memberi hak mengubah/menghapus repo orang lain.
    if (!(await isRepoAdminFor(user, repo))) {
      return reply.code(403).send({ error: "Only the repository owner can change settings" });
    }
    const body = (req.body || {}) as {
      description?: string; website?: string; visibility?: string;
      default_branch?: string; topics?: string[];
      // R-8 (parity/repo): arsip/unarsip lewat PATCH yang sama —
      // ini yang dipakai tombol Archive di Danger zone settings.
      // R-7 (parity/repo): tandai/hapus tanda template.
      archived?: boolean; is_template?: boolean;
    };
    if (body.visibility && body.visibility !== "public" && body.visibility !== "private") {
      return reply.code(400).send({ error: "visibility must be public or private" });
    }
    if ((body.archived !== undefined && typeof body.archived !== "boolean") ||
      (body.is_template !== undefined && typeof body.is_template !== "boolean")) {
      return reply.code(400).send({ error: "archived and is_template must be booleans" });
    }
    if (body.default_branch) {
      const barePath = repoDiskPath(repo.owner_username!, repo.name, !!repo.org_id);
      const branches = await listBranches(barePath);
      if (!branches.some((b) => b.name === body.default_branch)) {
        return reply.code(400).send({ error: `Branch does not exist: ${body.default_branch}` });
      }
      await run("git", ["--git-dir", barePath, "symbolic-ref", "HEAD", `refs/heads/${body.default_branch}`]);
    }
    const r = await pool.query<DbRepo>(
      `UPDATE repos SET
         description = COALESCE($2, description),
         website = COALESCE($3, website),
         visibility = COALESCE($4, visibility),
         default_branch = COALESCE($5, default_branch),
         topics = COALESCE($6, topics),
         archived = COALESCE($7, archived),
         is_template = COALESCE($8, is_template),
         updated_at = NOW()
       WHERE id=$1 RETURNING *`,
      [repo.id, body.description ?? null, body.website ?? null, body.visibility ?? null, body.default_branch ?? null, body.topics ?? null, body.archived ?? null, body.is_template ?? null],
    );
    const updated = { ...r.rows[0], owner_username: repo.owner_username };
    const counts = await repoCounts(repo.id);
    return reply.send({ repo: repoJson(updated, counts) });
  });

  app.delete("/api/v1/repos/:owner/:repo", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    // Same Admin bar as PATCH above (lihat isRepoAdminFor).
    // Ronde 4, TINGGI-2: bypass site admin DIHAPUS — is_admin tidak lagi
    // memberi hak mengubah/menghapus repo orang lain.
    if (!(await isRepoAdminFor(user, repo))) {
      return reply.code(403).send({ error: "Only the repository owner can delete it" });
    }
    const body = (req.body || {}) as { name?: string };
    if (body.name !== repo.name) {
      return reply.code(400).send({ error: "Confirm deletion by sending {\"name\": \"<repo name>\"}" });
    }
    await pool.query("DELETE FROM repos WHERE id=$1", [repo.id]);
    await deleteBareRepo(repo.owner_username!, repo.name, !!repo.org_id);
    await audit(user.id, "repo.delete", null, { name: `${repo.owner_username}/${repo.name}` });
    return reply.send({ ok: true });
  });

  /* ---------------- R-8 archive / unarchive (parity/repo) ----------------
   * GitHub: hanya owner/admin; repo yang diarsipkan jadi read-only dan
   * unarchive mengembalikannya seperti semula. PATCH /repos/:owner/:repo
   * dengan {archived} di atas melakukan hal yang sama — dua endpoint
   * eksplisit ini ada supaya aksi dari UI (tombol Archive di Danger
   * zone) dan API punya bentuk yang jelas + jejak audit sendiri.
   * Idempotent: mengarsip repo yang sudah diarsip (atau sebaliknya)
   * tetap 200 dengan state saat ini. */

  async function setArchived(
    req: FastifyRequest,
    reply: FastifyReply,
    archived: boolean,
  ): Promise<void> {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    if (!(await isRepoAdminFor(user, repo))) {
      return reply.code(403).send({ error: "Only the repository owner can archive it" });
    }
    const r = await pool.query<DbRepo>(
      "UPDATE repos SET archived=$2, updated_at=NOW() WHERE id=$1 RETURNING *",
      [repo.id, archived],
    );
    const updated = { ...r.rows[0], owner_username: repo.owner_username };
    await audit(user.id, archived ? "repo.archive" : "repo.unarchive", repo.id, {
      name: `${repo.owner_username}/${repo.name}`,
    });
    const counts = await repoCounts(repo.id);
    return reply.send({ repo: repoJson(updated, counts) });
  }

  app.post("/api/v1/repos/:owner/:repo/archive", (req, reply) => setArchived(req, reply, true));
  app.post("/api/v1/repos/:owner/:repo/unarchive", (req, reply) => setArchived(req, reply, false));

  /* ---------------- R-7 generate from template (parity/repo) ----------------
   * GitHub-style "Use this template": POST
   * /api/v1/repos/:owner/:repo/generate {name, description?, visibility?,
   * owner?}. Template harus bertanda is_template dan boleh dibaca
   * pemanggil (template privat butuh akses baca — loadRepoOr404
   * menyamarkan 404 seperti biasa). Repo baru berisi ISI default
   * branch template dalam SATU commit awal ("Initial commit"), tanpa
   * riwayat template — persis GitHub generate. Hanya default branch
   * yang disalin (branch lain template tidak ikut, seperti GitHub).
   * owner: slug org (pemanggil harus owner org itu) atau username
   * pemanggil sendiri; kosong = akun pribadi pemanggil. Repo baru
   * TIDAK mewarisi is_template. */

  app.post("/api/v1/repos/:owner/:repo/generate", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const template = loaded.repo;
    if (!template.is_template) {
      return reply.code(400).send({ error: "Repository is not a template repository" });
    }
    const body = (req.body || {}) as {
      name?: string; description?: string; visibility?: string; owner?: string;
    };
    const name = (body.name || "").trim();
    if (!isValidRepoName(name)) {
      return reply.code(400).send({ error: "Invalid repo name: 1–100 characters; no / \\ ? # %, no .., no leading or trailing spaces" });
    }
    const visibility = body.visibility === "private" ? "private" : "public";
    // Target namespace: akun pribadi pemanggil, atau org yang
    // dimilikinya (role owner — sama seperti pembuatan repo org).
    const targetOwner = (body.owner || "").trim();
    let orgId: string | null = null;
    let targetOwnerName = user.username;
    let isOrgTarget = false;
    if (targetOwner && targetOwner.toLowerCase() !== user.username.toLowerCase()) {
      const o = await pool.query<{ id: string; slug: string }>(
        `SELECT o.id, o.slug FROM orgs o JOIN org_members m ON m.org_id=o.id
         WHERE LOWER(o.slug)=LOWER($1) AND m.user_id=$2 AND m.role='owner'`,
        [targetOwner, user.id],
      );
      if (!o.rows[0]) {
        return reply.code(400).send({ error: "Organization not found or you are not its owner" });
      }
      orgId = o.rows[0].id;
      targetOwnerName = o.rows[0].slug;
      isOrgTarget = true;
    }
    const dup = orgId
      ? await pool.query("SELECT 1 FROM repos WHERE org_id=$1 AND lower(name)=lower($2)", [orgId, name])
      : await pool.query("SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2)", [user.id, name]);
    if (dup.rows.length) {
      return reply.code(400).send({ error: "A repository with this name already exists" });
    }
    const srcPath = repoDiskPath(template.owner_username!, template.name, !!template.org_id);
    if (!fs.existsSync(srcPath)) {
      return reply.code(404).send({ error: "Template repository has no git data on disk" });
    }
    const dstPath = repoDiskPath(targetOwnerName, name, isOrgTarget);
    if (fs.existsSync(dstPath)) {
      return reply.code(400).send({ error: "A repository with this name already exists" });
    }
    const barePath = await createBareRepo(targetOwnerName, name, isOrgTarget);
    let repoId: string | null = null;
    try {
      const r = await pool.query<DbRepo>(
        `INSERT INTO repos (owner_id, org_id, owner_type, name, description, visibility, default_branch, is_template)
         VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE) RETURNING *`,
        [user.id, orgId, isOrgTarget ? "org" : "user", name, body.description ?? null, visibility, template.default_branch],
      );
      repoId = r.rows[0].id;
      const repo = { ...r.rows[0], owner_username: targetOwnerName };
      // Salin isi default branch template sebagai SATU commit awal.
      // GitHub generate = riwayat baru; commit template TIDAK ikut.
      const head = await headSha(srcPath);
      if (head) {
        await copyTemplateContent(srcPath, template.default_branch, barePath, user.username, authorEmailFor(user));
      }
      await audit(user.id, "repo.generate", repo.id, {
        template: `${template.owner_username}/${template.name}`,
        name: `${targetOwnerName}/${name}`,
      });
      const counts = await repoCounts(repo.id);
      return reply.code(201).send({ repo: repoJson(repo, counts) });
    } catch (e) {
      if (repoId) await pool.query("DELETE FROM repos WHERE id=$1", [repoId]).catch(() => undefined);
      await deleteBareRepo(targetOwnerName, name, isOrgTarget).catch(() => undefined);
      throw e;
    }
  });

  /* ---------------- import ---------------- */

  app.post("/api/v1/repos/import", async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body || {}) as { url?: string; name?: string; visibility?: string; description?: string };
    if (!body.url) return reply.code(400).send({ error: "url is required" });
    let url: URL;
    try {
      url = await assertPublicUrl(body.url);
    } catch (e) {
      return reply.code(400).send({ error: errMessage(e) });
    }
    // Infer the name from the source URL, keeping its original casing and
    // spaces/unicode; only characters that can never be in a repo name are
    // stripped. An explicit body.name is used exactly as given (trimmed).
    let rawInferred = path.basename(url.pathname.replace(/\.git$/, ""));
    try { rawInferred = decodeURIComponent(rawInferred); } catch { /* keep raw */ }
    const inferred = rawInferred.replace(/[/\\?#%\u0000-\u001F\u007F]/g, "").trim() || "imported";
    const name = (body.name || inferred).trim();
    if (!isValidRepoName(name)) return reply.code(400).send({ error: "Invalid repo name" });
    const visibility = body.visibility === "private" ? "private" : "public";
    const dup = await pool.query("SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2)", [user.id, name]);
    if (dup.rows.length) return reply.code(400).send({ error: "A repository with this name already exists" });

    const barePath = repoDiskPath(user.username, name);
    if (fs.existsSync(barePath)) return reply.code(400).send({ error: "A repository with this name already exists" });
    fs.mkdirSync(path.dirname(barePath), { recursive: true });
    // Clone with the URL as given (it may carry a token for a private
    // source). The URL is NEVER logged; errors only mention the redacted form.
    const clone = await runOk("git", ["clone", "--mirror", body.url, barePath], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (clone.code !== 0) {
      fs.rmSync(barePath, { recursive: true, force: true });
      const msg = (clone.stderr || "clone failed").replace(body.url, redactUrl(body.url));
      return reply.code(400).send({ error: `Import failed: ${msg.split("\n").slice(0, 3).join(" ")}` });
    }
    await runOk("git", ["--git-dir", barePath, "remote", "remove", "origin"]);
    installPreReceiveHook(barePath);
    const headR = await runOk("git", ["--git-dir", barePath, "symbolic-ref", "--short", "HEAD"]);
    const defaultBranch = headR.code === 0 ? headR.stdout.trim() : "main";
    const r = await pool.query<DbRepo>(
      `INSERT INTO repos (owner_id, name, description, visibility, default_branch)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [user.id, name, body.description || `Imported from ${redactUrl(body.url)}`, visibility, defaultBranch],
    );
    const repo = { ...r.rows[0], owner_username: user.username };
    await audit(user.id, "repo.import", repo.id, { source: redactUrl(body.url) });
    return reply.code(201).send({ repo: repoJson(repo, { stars: 0, forks: 0, watchers: 0 }) });
  });

  /* ---------------- star / watch / fork ---------------- */

  const MAX_PINS = 6;

  app.post("/api/v1/repos/:owner/:repo/star", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    await pool.query("INSERT INTO stars (user_id, repo_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [user.id, loaded.repo.id]);
    const counts = await repoCounts(loaded.repo.id);
    return reply.send({ ok: true, stars: counts.stars });
  });

  app.delete("/api/v1/repos/:owner/:repo/star", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    await pool.query("DELETE FROM stars WHERE user_id=$1 AND repo_id=$2", [user.id, loaded.repo.id]);
    const counts = await repoCounts(loaded.repo.id);
    return reply.send({ ok: true, stars: counts.stars });
  });

  app.get("/api/v1/repos/:owner/:repo/stargazers", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const r = await pool.query(
      "SELECT u.username, u.bio, s.created_at FROM stars s JOIN users u ON u.id=s.user_id WHERE s.repo_id=$1 ORDER BY s.created_at DESC",
      [loaded.repo.id],
    );
    return reply.send({ stargazers: r.rows });
  });

  /* ---------------- pin / unpin (profile pins, max 6) ----------------
   * Only the repository owner can pin it to their own profile, like
   * GitHub. Pinning twice is idempotent; unpinning a repo that is not
   * pinned is idempotent too. Position is the next free slot, so the
   * pinned list comes back in the order repos were pinned. */

  app.post("/api/v1/repos/:owner/:repo/pin", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (loaded.repo.owner_id !== user.id) {
      return reply.code(403).send({ error: "Only the repository owner can pin it to their profile" });
    }
    const existing = await pool.query(
      "SELECT position FROM pins WHERE user_id=$1 AND repo_id=$2",
      [user.id, loaded.repo.id],
    );
    if (existing.rows[0]) {
      return reply.send({ ok: true, pinned: true, position: existing.rows[0].position });
    }
    const count = await pool.query("SELECT COUNT(*)::int AS n FROM pins WHERE user_id=$1", [user.id]);
    if (count.rows[0].n >= MAX_PINS) {
      return reply.code(400).send({ error: `You can pin up to ${MAX_PINS} repositories` });
    }
    const pos = await pool.query(
      "SELECT COALESCE(MAX(position),0)+1 AS p FROM pins WHERE user_id=$1",
      [user.id],
    );
    const position = pos.rows[0].p as number;
    await pool.query(
      "INSERT INTO pins (user_id, repo_id, position) VALUES ($1,$2,$3)",
      [user.id, loaded.repo.id, position],
    );
    return reply.send({ ok: true, pinned: true, position });
  });

  app.delete("/api/v1/repos/:owner/:repo/pin", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (loaded.repo.owner_id !== user.id) {
      return reply.code(403).send({ error: "Only the repository owner can unpin it" });
    }
    await pool.query("DELETE FROM pins WHERE user_id=$1 AND repo_id=$2", [user.id, loaded.repo.id]);
    return reply.send({ ok: true, pinned: false });
  });

  app.post("/api/v1/repos/:owner/:repo/watch", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const body = (req.body || {}) as { level?: string };
    const level = ["all", "participating", "ignore", "releases"].includes(body.level || "") ? body.level! : "all";
    await pool.query(
      "INSERT INTO watches (user_id, repo_id, level) VALUES ($1,$2,$3) ON CONFLICT (user_id, repo_id) DO UPDATE SET level=$3",
      [user.id, loaded.repo.id, level],
    );
    const counts = await repoCounts(loaded.repo.id);
    return reply.send({ ok: true, watchers: counts.watchers });
  });

  app.delete("/api/v1/repos/:owner/:repo/watch", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    await pool.query("DELETE FROM watches WHERE user_id=$1 AND repo_id=$2", [user.id, loaded.repo.id]);
    const counts = await repoCounts(loaded.repo.id);
    return reply.send({ ok: true, watchers: counts.watchers });
  });

  app.get("/api/v1/repos/:owner/:repo/watchers", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const r = await pool.query(
      "SELECT u.username, w.level, w.created_at FROM watches w JOIN users u ON u.id=w.user_id WHERE w.repo_id=$1 ORDER BY w.created_at DESC",
      [loaded.repo.id],
    );
    return reply.send({ watchers: r.rows });
  });

  app.post("/api/v1/repos/:owner/:repo/fork", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const src = loaded.repo;
    if (src.owner_id === user.id) {
      return reply.code(400).send({ error: "You cannot fork your own repository" });
    }
    const body = (req.body || {}) as { owner?: string };
    if (body.owner && body.owner.toLowerCase() !== user.username.toLowerCase()) {
      return reply.code(400).send({ error: "Forking into another account is not supported in v1" });
    }
    const dup = await pool.query("SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2)", [user.id, src.name]);
    if (dup.rows.length) return reply.code(400).send({ error: "You already have a fork of this repository" });
    const srcPath = repoDiskPath(src.owner_username!, src.name, !!src.org_id);
    const dstPath = repoDiskPath(user.username, src.name);
    if (!fs.existsSync(srcPath)) return reply.code(404).send({ error: "Source repository has no git data on disk" });
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const clone = await runOk("git", ["clone", "--bare", srcPath, dstPath]);
    if (clone.code !== 0) return reply.code(500).send({ error: `Fork failed: ${clone.stderr.split("\n")[0]}` });
    installPreReceiveHook(dstPath);
    const r = await pool.query<DbRepo>(
      `INSERT INTO repos (owner_id, name, description, website, visibility, default_branch, is_fork, forked_from)
       VALUES ($1,$2,$3,$4,$5,$6,TRUE,$7) RETURNING *`,
      [user.id, src.name, src.description, src.website, src.visibility, src.default_branch, src.id],
    );
    const fork = { ...r.rows[0], owner_username: user.username };
    await pool.query("INSERT INTO forks (source_repo_id, fork_repo_id) VALUES ($1,$2)", [src.id, fork.id]);
    await audit(user.id, "repo.fork", fork.id, { source: `${src.owner_username}/${src.name}` });
    const counts = await repoCounts(fork.id);
    return reply.code(201).send({ repo: repoJson(fork, counts) });
  });

  app.get("/api/v1/repos/:owner/:repo/forks", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const r = await pool.query(
      `SELECT r.*, u.username AS owner_username FROM repos r JOIN users u ON u.id=r.owner_id
       WHERE r.forked_from=$1 ORDER BY r.created_at DESC`,
      [loaded.repo.id],
    );
    const forks = await Promise.all(
      r.rows.map(async (row) => repoJson(row as DbRepo, await repoCounts(row.id))),
    );
    return reply.send({ forks });
  });

  /* ---------------- git browsing ---------------- */

  app.get("/api/v1/repos/:owner/:repo/git/tree", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const q = req.query as { ref?: string; path?: string };
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    if (!fs.existsSync(barePath)) return reply.send({ entries: [], ref: null, path: q.path || "" });
    try {
      const sha = await resolveRef(barePath, q.ref, loaded.repo.default_branch);
      const sub = (q.path || "").replace(/^\/+|\/+$/g, "");
      // ?recursive=1: daftar semua file (untuk "Go to file"); tanpa
      // info commit — satu ls-tree -r.
      if ((req.query as { recursive?: string }).recursive === "1") {
        const entries = await listTreeRecursive(barePath, sha);
        return reply.send({ entries, ref: q.ref || loaded.repo.default_branch, sha, path: q.path || "", recursive: true });
      }
      // Ronde 5: tiap entri membawa commit terakhirnya (pesan + waktu),
      // seperti tabel file GitHub.
      const entries = await listTreeWithLastCommits(barePath, sha, sub);
      return reply.send({ entries, ref: q.ref || loaded.repo.default_branch, sha, path: q.path || "" });
    } catch (e) {
      // A repo with no commits yet has no refs at all: report an empty
      // tree so the Code tab shows "No commits yet" instead of an error.
      // Repos with history still 404 on genuinely unknown refs.
      if ((await headSha(barePath)) === null) {
        return reply.send({ entries: [], ref: q.ref || loaded.repo.default_branch, sha: null, path: q.path || "" });
      }
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/blob", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const q = req.query as { ref?: string; path?: string };
    if (!q.path) return reply.code(400).send({ error: "path is required" });
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, q.ref, loaded.repo.default_branch);
      const blob = await readBlob(barePath, sha, q.path);
      return reply.send({
        path: q.path,
        ref: q.ref || loaded.repo.default_branch,
        sha,
        size: blob.size,
        is_binary: blob.isBinary,
        content: blob.isBinary ? blob.content.toString("base64") : blob.content.toString("utf8"),
        encoding: blob.isBinary ? "base64" : "utf8",
      });
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/blame", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const q = req.query as { ref?: string; path?: string };
    if (!q.path) return reply.code(400).send({ error: "path is required" });
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, q.ref, loaded.repo.default_branch);
      const lines = await blameFile(barePath, sha, q.path);
      return reply.send({ path: q.path, ref: q.ref || loaded.repo.default_branch, lines });
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/commits", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const q = req.query as { ref?: string; path?: string; author?: string; limit?: string };
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    if (!fs.existsSync(barePath)) return reply.send({ commits: [] });
    try {
      const sha = await resolveRef(barePath, q.ref, loaded.repo.default_branch);
      const commits = await listCommits(barePath, sha, {
        path: q.path,
        author: q.author,
        limit: Math.min(Math.max(Number(q.limit || 30) || 30, 1), 100),
      });
      // Ronde 5: total commit yang benar (rev-list --count), bukan
      // jumlah hasil fetch — halaman repo sebelumnya menampilkan
      // "5 commits" untuk repo berisi 100 commit.
      const countArgs = ["--git-dir", barePath, "rev-list", "--count", sha];
      if (q.path) countArgs.push("--", q.path);
      const countR = await runOk("git", countArgs);
      const total = countR.code === 0 ? Number(countR.stdout.trim() || 0) : commits.length;
      return reply.send({ commits: await maskCommitEmails(commits), ref: q.ref || loaded.repo.default_branch, total });
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/commits/:sha", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { sha } = req.params as { sha: string };
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const full = await resolveRef(barePath, sha, loaded.repo.default_branch);
      const result = await commitDiff(barePath, full);
      if (!result.commit) return reply.code(404).send({ error: "Commit not found" });
      const [masked] = await maskCommitEmails([result.commit]);
      return reply.send({ ...result, commit: masked });
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/compare/:spec", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { spec } = req.params as { spec: string };
    const m = spec.match(/^(.+)\.\.\.(.+)$/);
    if (!m) return reply.code(400).send({ error: "Compare spec must be base...head" });
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const result = await compareRefs(barePath, decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      return reply.send(result);
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/git/branches", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    if (!fs.existsSync(barePath)) return reply.send({ branches: [] });
    return reply.send({ branches: await listBranches(barePath) });
  });

  app.post("/api/v1/repos/:owner/:repo/git/branches", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const body = (req.body || {}) as { name?: string; from?: string };
    const name = (body.name || "").trim();
    if (!/^[A-Za-z0-9._\-\/]+$/.test(name) || name.includes("..")) {
      return reply.code(400).send({ error: "Invalid branch name" });
    }
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const fromSha = await resolveRef(barePath, body.from, loaded.repo.default_branch);
      const exists = await runOk("git", ["--git-dir", barePath, "show-ref", "--verify", `refs/heads/${name}`]);
      if (exists.code === 0) return reply.code(400).send({ error: "Branch already exists" });
      await run("git", ["--git-dir", barePath, "update-ref", `refs/heads/${name}`, fromSha]);
      await audit(user.id, "branch.create", loaded.repo.id, { branch: name, from: fromSha });
      // Actions (Tim SB Git Parity, A-5): `create` event (branch).
      // Best-effort, satu baris pemanggil — kegagalan trigger tidak
      // boleh menggagalkan branch yang sudah dibuat.
      await triggerCreateRuns({ repo: { id: loaded.repo.id, owner: loaded.repo.owner_username!, name: loaded.repo.name, isOrg: !!loaded.repo.org_id, defaultBranch: loaded.repo.default_branch }, ref: `refs/heads/${name}`, refType: "branch", headSha: fromSha, actorId: user.id }).catch(() => undefined);
      return reply.code(201).send({ branch: { name, sha: fromSha } });
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.delete("/api/v1/repos/:owner/:repo/git/branches/:name", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const { name } = req.params as { name: string };
    if (name === loaded.repo.default_branch) {
      return reply.code(400).send({ error: "Cannot delete the default branch" });
    }
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    // Ronde 6, P2-A: pola bug yang sama seperti hapus tag sebelum
    // diperbaiki (P1-A) — `git update-ref -d` mengembalikan 0 WALAU ref
    // tidak ada (hapus ref yang tak ada = no-op sukses), jadi keberadaan
    // branch harus dicek dulu, kalau tidak DELETE branch yang sudah
    // hilang akan salah menjawab 200.
    const exists = await runOk("git", ["--git-dir", barePath, "show-ref", "--verify", `refs/heads/${name}`]);
    if (exists.code !== 0) return reply.code(404).send({ error: "Branch not found" });
    const r = await runOk("git", ["--git-dir", barePath, "update-ref", "-d", `refs/heads/${name}`]);
    if (r.code !== 0) return reply.code(404).send({ error: "Branch not found" });
    return reply.send({ ok: true });
  });

  app.get("/api/v1/repos/:owner/:repo/git/tags", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    if (!fs.existsSync(barePath)) return reply.send({ tags: [] });
    return reply.send({ tags: await listTags(barePath) });
  });

  app.post("/api/v1/repos/:owner/:repo/git/tags", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const body = (req.body || {}) as { name?: string; ref?: string; message?: string };
    const name = (body.name || "").trim();
    if (!/^[A-Za-z0-9._\-]+$/.test(name)) return reply.code(400).send({ error: "Invalid tag name" });
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, body.ref, loaded.repo.default_branch);
      if (body.message) {
        await run("git", ["--git-dir", barePath, "tag", "-a", name, sha, "-m", body.message]);
      } else {
        await run("git", ["--git-dir", barePath, "update-ref", `refs/tags/${name}`, sha]);
      }
      // Actions (Tim SB Git Parity, A-5): `create` event (tag).
      // Best-effort, satu baris pemanggil — kegagalan trigger tidak
      // boleh menggagalkan tag yang sudah dibuat.
      await triggerCreateRuns({ repo: { id: loaded.repo.id, owner: loaded.repo.owner_username!, name: loaded.repo.name, isOrg: !!loaded.repo.org_id, defaultBranch: loaded.repo.default_branch }, ref: `refs/tags/${name}`, refType: "tag", headSha: sha, actorId: user.id }).catch(() => undefined);
      return reply.code(201).send({ tag: { name, sha } });
    } catch (e) {
      return reply.code(400).send({ error: errMessage(e) });
    }
  });

  app.delete("/api/v1/repos/:owner/:repo/git/tags/:name", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const { name } = req.params as { name: string };
    // Nama tag yang sama persis dengan aturan pembuatan (POST /git/tags):
    // karakter aneh / traversal ditolak 400, bukan diteruskan ke git.
    if (!/^[A-Za-z0-9._\-]+$/.test(name)) return reply.code(400).send({ error: "Invalid tag name" });
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    // CATATAN: `git update-ref -d` mengembalikan 0 WALAU ref tidak ada
    // (hapus ref yang tak ada = no-op sukses) — jadi keberadaan tag
    // harus dicek dulu, kalau tidak DELETE tag yang sudah hilang akan
    // salah menjawab 200.
    const exists = await runOk("git", ["--git-dir", barePath, "show-ref", "--verify", `refs/tags/${name}`]);
    if (exists.code !== 0) return reply.code(404).send({ error: "Tag not found" });
    const r = await runOk("git", ["--git-dir", barePath, "update-ref", "-d", `refs/tags/${name}`]);
    if (r.code !== 0) return reply.code(404).send({ error: "Tag not found" });
    return reply.send({ ok: true });
  });

  /* ---------------- web file edit ---------------- */

  app.post("/api/v1/repos/:owner/:repo/git/files", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const body = (req.body || {}) as {
      path?: string; content?: string; message?: string; branch?: string; mode?: string;
    };
    const filePath = (body.path || "").replace(/^\/+/, "");
    const mode = body.mode || "update";
    if (!filePath || filePath.includes("..")) return reply.code(400).send({ error: "Invalid path" });
    if (!["create", "update", "delete"].includes(mode)) return reply.code(400).send({ error: "mode must be create, update or delete" });
    if (mode !== "delete" && body.content === undefined) return reply.code(400).send({ error: "content is required" });
    const branch = (body.branch || loaded.repo.default_branch).trim();
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      let baseSha: string | null = null;
      const branchR = await runOk("git", ["--git-dir", barePath, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
      if (branchR.code === 0) {
        baseSha = branchR.stdout.trim();
      } else if (branch !== loaded.repo.default_branch) {
        baseSha = await resolveRef(barePath, loaded.repo.default_branch, loaded.repo.default_branch);
      } else {
        baseSha = await headSha(barePath);
      }
      const message = body.message || `${mode === "delete" ? "Delete" : mode === "create" ? "Create" : "Update"} ${filePath} via web`;
      const sha = await commitFilesPlumbing(barePath, {
        baseSha,
        branch,
        files: [{ path: filePath, content: mode === "delete" ? null : body.content!, mode: mode as "create" | "update" | "delete" }],
        message,
        authorName: user.username,
        authorEmail: authorEmailFor(user),
      });
      await pool.query("UPDATE repos SET updated_at=NOW() WHERE id=$1", [loaded.repo.id]);
      await audit(user.id, "file.edit", loaded.repo.id, { path: filePath, mode, branch, commit: sha });
      // Web commits bypass git hooks (plumbing, bukan push) — picu
      // Actions push secara eksplisit. Best-effort: kegagalan trigger
      // tidak boleh menggagalkan commit yang sudah mendarat.
      {
        const triggerRepo: TriggerRepo = { id: loaded.repo.id, owner: loaded.repo.owner_username!, name: loaded.repo.name, isOrg: !!loaded.repo.org_id, defaultBranch: loaded.repo.default_branch };
        await triggerPushRuns({ repo: triggerRepo, ref: `refs/heads/${branch}`, oldSha: baseSha || "0000000000000000000000000000000000000000", newSha: sha, actorId: user.id }).catch(() => undefined);
        // Ronde 6, P2-B: commit web juga memindai keamanan (plumbing
        // melewati git hook) — hanya default branch, best-effort.
        void runSecurityScansForPush(triggerRepo, `refs/heads/${branch}`, sha).catch(() => undefined);
      }
      return reply.code(201).send({ commit: sha, branch, path: filePath });
    } catch (e) {
      return reply.code(400).send({ error: errMessage(e) });
    }
  });

  /* ---------------- web file upload (multipart, many files, one commit) ---------------- */

  app.post("/api/v1/repos/:owner/:repo/git/files/upload", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    if (!(await canWriteRepo(user, loaded.repo))) return reply.code(403).send({ error: "Write access required" });
    // R-8 (parity/repo): repo arsip read-only — tulis ditolak.
    if (rejectIfArchived(loaded.repo, reply)) return;
    const ct = String(req.headers["content-type"] || "");
    if (!ct.includes("multipart/form-data")) {
      return reply.code(400).send({ error: "Content-Type must be multipart/form-data" });
    }
    const raw = req.body as unknown;
    if (!Buffer.isBuffer(raw)) {
      return reply.code(400).send({ error: "Upload body could not be read" });
    }
    let parsed: { fields: Record<string, string>; files: Array<{ filename: string; contentType: string; data: Buffer }> };
    try {
      parsed = parseMultipartMulti(raw, ct);
    } catch (e) {
      return reply.code(400).send({ error: errMessage(e) });
    }
    const { fields, files } = parsed;
    if (files.length === 0) return reply.code(400).send({ error: "At least one file is required" });
    if (files.length > MAX_UPLOAD_FILES) {
      return reply.code(400).send({ error: `Too many files: max ${MAX_UPLOAD_FILES} per upload` });
    }
    const totalBytes = files.reduce((n, f) => n + f.data.length, 0);
    if (totalBytes > MAX_UPLOAD_BYTES) {
      return reply.code(400).send({ error: `Upload too large: max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB total` });
    }
    const dir = (fields.dir || "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (dir.includes("..") || dir.startsWith("/")) {
      return reply.code(400).send({ error: "Invalid dir" });
    }
    const branch = (fields.branch || loaded.repo.default_branch).trim();
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    const seen = new Set<string>();
    const ops: Array<{ path: string; content: Buffer; mode: "update" }> = [];
    for (const f of files) {
      // Ronde 6, F-1 (upload folder): terima path RELATIF per file apa
      // adanya (mis. `src/app.js`) — dulu sengaja dipotong jadi basename
      // sehingga struktur folder tidak pernah bisa diunggah. Validasi
      // ketat di cleanUploadRelPath: tolak absolut, `..`, segmen kosong.
      // Nama file polos (`app.js`, upload lama) tetap jalan: itu path
      // relatif satu segmen yang valid.
      const rel = cleanUploadRelPath(f.filename);
      if (!rel) {
        return reply.code(400).send({ error: `Invalid filename: ${f.filename}` });
      }
      const target = dir ? `${dir}/${rel}` : rel;
      if (seen.has(target)) {
        return reply.code(400).send({ error: `Duplicate file in upload: ${target}` });
      }
      seen.add(target);
      ops.push({ path: target, content: f.data, mode: "update" });
    }
    try {
      let baseSha: string | null = null;
      const branchR = await runOk("git", ["--git-dir", barePath, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
      if (branchR.code === 0) {
        baseSha = branchR.stdout.trim();
      } else if (branch !== loaded.repo.default_branch) {
        baseSha = await resolveRef(barePath, loaded.repo.default_branch, loaded.repo.default_branch);
      } else {
        baseSha = await headSha(barePath);
      }
      const message = fields.message?.trim()
        || (ops.length === 1 ? `Add ${ops[0].path} via web` : `Upload ${ops.length} files via web`);
      const sha = await commitFilesPlumbing(barePath, {
        baseSha,
        branch,
        files: ops,
        message,
        authorName: user.username,
        authorEmail: authorEmailFor(user),
      });
      await pool.query("UPDATE repos SET updated_at=NOW() WHERE id=$1", [loaded.repo.id]);
      await audit(user.id, "file.upload", loaded.repo.id, {
        branch, commit: sha, files: ops.map((o) => o.path), count: ops.length,
      });
      // Seperti commit file web di atas: upload plumbing tidak melewati
      // git hook, jadi picu Actions push secara eksplisit (best-effort).
      {
        const triggerRepo: TriggerRepo = { id: loaded.repo.id, owner: loaded.repo.owner_username!, name: loaded.repo.name, isOrg: !!loaded.repo.org_id, defaultBranch: loaded.repo.default_branch };
        await triggerPushRuns({ repo: triggerRepo, ref: `refs/heads/${branch}`, oldSha: baseSha || "0000000000000000000000000000000000000000", newSha: sha, actorId: user.id }).catch(() => undefined);
        // Ronde 6, P2-B: upload web juga memindai keamanan (lihat commit
        // file di atas) — hanya default branch, best-effort.
        void runSecurityScansForPush(triggerRepo, `refs/heads/${branch}`, sha).catch(() => undefined);
      }
      return reply.code(201).send({ commit: sha, branch, files: ops.map((o) => o.path) });
    } catch (e) {
      return reply.code(400).send({ error: errMessage(e) });
    }
  });

  /* ---------------- archive / raw ---------------- */

  app.get("/api/v1/repos/:owner/:repo/archive/:ref.zip", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { ref } = req.params as { ref: string };
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, ref, loaded.repo.default_branch);
      const { execFile } = await import("child_process");
      const buf: Buffer = await new Promise((resolve, reject) => {
        execFile("git", ["--git-dir", barePath, "archive", "--format=zip", `--prefix=${loaded.repo.name}-${ref}/`, sha],
          { maxBuffer: 200 * 1024 * 1024, encoding: "buffer" },
          (err, stdout) => (err ? reject(err) : resolve(stdout as unknown as Buffer)));
      });
      return reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${loaded.repo.name}-${ref}.zip"`)
        .send(buf);
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/archive/:ref.tar.gz", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { ref } = req.params as { ref: string };
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, ref, loaded.repo.default_branch);
      const { execFile } = await import("child_process");
      const buf: Buffer = await new Promise((resolve, reject) => {
        execFile("git", ["--git-dir", barePath, "archive", "--format=tar.gz", `--prefix=${loaded.repo.name}-${ref}/`, sha],
          { maxBuffer: 200 * 1024 * 1024, encoding: "buffer" },
          (err, stdout) => (err ? reject(err) : resolve(stdout as unknown as Buffer)));
      });
      return reply
        .header("Content-Type", "application/gzip")
        .header("Content-Disposition", `attachment; filename="${loaded.repo.name}-${ref}.tar.gz"`)
        .send(buf);
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  app.get("/api/v1/repos/:owner/:repo/raw/:ref/*", async (req, reply) => {
    const loaded = await loadRepoOr404(req, reply);
    if (!loaded) return;
    const { ref } = req.params as { ref: string; "*": string };
    const filePath = (req.params as { "*": string })["*"] || "";
    const barePath = repoDiskPath(loaded.repo.owner_username!, loaded.repo.name, !!loaded.repo.org_id);
    try {
      const sha = await resolveRef(barePath, ref, loaded.repo.default_branch);
      const blob = await readBlob(barePath, sha, filePath);
      return reply.type(contentTypeFor(filePath)).send(blob.content);
    } catch (e) {
      return reply.code(404).send({ error: errMessage(e) });
    }
  });

  /* ---------------- Pages (static site) ---------------- */

  app.get("/pages/:owner/:repo/*", async (req, reply) => {
    const { owner, repo: repoName } = req.params as { owner: string; repo: string; "*": string };
    const repo = await getRepo(owner, repoName);
    if (!repo) return reply.code(404).type("text/plain").send("Repository not found");
    const user = await authenticate(req);
    if (!(await canReadRepoAsync(user, repo))) {
      return reply.code(404).type("text/plain").send("Page not found");
    }
    return servePagesRepo(req, reply, repo);
  });
}

/* Pages route is registered above inside registerRepoRoutes. */

/**
 * Layani konten Pages untuk satu repo (gh-pages -> fallback /docs).
 * Dipakai route /pages/:owner/:repo/* (dengan auth, termasuk repo privat
 * bagi yang login) DAN routing Pages-by-hostname (tanpa auth, hanya repo
 * publik — resolvePagesRepo sudah menyaringnya). Isi = badan handler lama
 * verbatim, tanpa perubahan logika.
 *
 * Pengaturan Pages (repo_pages, migrasi 014; GAP-1):
 * - enabled=false -> 404 "Pages is disabled" (admin mematikan dari
 *   Settings; domain custom ke repo ini juga ditolak di POST domains).
 * - source='gh-pages' (sudah dikonfigurasi) -> HANYA branch gh-pages,
 *   tanpa fallback /docs. source='docs' -> HANYA /docs di default branch.
 * - Belum dikonfigurasi (tanpa baris) -> perilaku lama: gh-pages dulu,
 *   fallback /docs. Repo yang sudah live tidak berubah sampai admin
 *   menyimpan pengaturannya.
 */
export async function servePagesRepo(
  req: FastifyRequest,
  reply: FastifyReply,
  repo: DbRepo,
): Promise<void> {
  const sub = ((req.params as { "*": string })["*"] || "").replace(/^\/+/, "");
  const barePath = repoDiskPath(repo.owner_username!, repo.name, !!repo.org_id);
  // Service Pages-only punya volume sendiri yang mulai kosong (Fase 2):
  // mirror malas dari service aplikasi bila bare repo belum ada di disk.
  // Di service aplikasi ini no-op untuk repo yang sudah ada, dan tetap
  // false (404 di bawah) untuk repo yang memang tidak ada. Kegagalan
  // mirror tidak pernah menggagalkan request — 404 lama tetap dijawab.
  await ensurePagesMirrorRepo(repo.owner_username!, repo.name, !!repo.org_id).catch(() => false);
  if (!fs.existsSync(barePath)) {
    return reply.code(404).type("text/plain").send("This repository has no Pages site yet (publish a gh-pages branch or a /docs folder on the default branch)");
  }
  // Pengaturan Pages: gagal baca (mis. tabel belum ada) -> perlakukan
  // sebagai belum dikonfigurasi, jangan gagalkan penyajian.
  const pages = await getPagesSettings(repo.id).catch(() => ({ enabled: true, source: "gh-pages" as const, configured: false }));
  if (!pages.enabled) {
    return reply.code(404).type("text/plain").send("Pages is disabled for this repository");
  }
  // Prefer the gh-pages branch; fall back to /docs on the default branch.
  // Bila sumber dipilih eksplisit 'docs', gh-pages diabaikan sama sekali.
  let baseRef: string | null = null;
  let prefix = "";
  const ghPages = await runOk("git", ["--git-dir", barePath, "rev-parse", "--verify", "refs/heads/gh-pages^{commit}"]);
  if (ghPages.code === 0 && !(pages.configured && pages.source === "docs")) {
    baseRef = ghPages.stdout.trim();
  } else if (pages.configured && pages.source === "gh-pages") {
    // Sumber dipilih eksplisit gh-pages dan branch itu tidak ada:
    // jangan sajikan /docs sebagai pengganti diam-diam.
    return reply.code(404).type("text/plain").send("This repository has no Pages site yet (publish a gh-pages branch)");
  } else {
    try {
      baseRef = await resolveRef(barePath, repo.default_branch, repo.default_branch);
      prefix = "docs/";
    } catch {
      return reply.code(404).type("text/plain").send("This repository has no Pages site yet (publish a gh-pages branch or a /docs folder on the default branch)");
    }
    // /docs must actually exist.
    const docsCheck = await runOk("git", ["--git-dir", barePath, "cat-file", "-e", `${baseRef}:docs`]);
    if (docsCheck.code !== 0) {
      return reply.code(404).type("text/plain").send("This repository has no Pages site yet (publish a gh-pages branch or a /docs folder on the default branch)");
    }
  }
  let filePath = prefix + (sub || "index.html");
  try {
    const blob = await readBlob(barePath, baseRef!, filePath);
    return reply.type(contentTypeFor(filePath)).send(blob.content);
  } catch {
    // Directory request without trailing file: try index.html inside it.
    if (!sub.endsWith(".html")) {
      try {
        const blob = await readBlob(barePath, baseRef!, `${filePath.replace(/\/$/, "")}/index.html`);
        return reply.type("text/html; charset=utf-8").send(blob.content);
      } catch { /* fall through to 404 */ }
    }
    return reply.code(404).type("text/plain").send("Page not found");
  }
}
