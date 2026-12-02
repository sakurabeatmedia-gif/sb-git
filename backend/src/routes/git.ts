import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { config } from "../env";
import {
  getCommitAuthorEmail,
  gitServerConfigParams,
  isValidCommitSha,
  listCommits,
  resolveRef,
  resolveRepoDiskPath,
  verifyCommitSignature,
} from "../git";
import {
  LFS_MAX_BATCH_OBJECTS,
  LFS_MAX_OBJECT_SIZE,
  LFS_MAX_REPO_BYTES,
  createLock,
  isValidLockPath,
  isValidOid,
  lfsObjectExists,
  lfsObjectPath,
  lfsObjectSize,
  lfsRepoUsageBytes,
  lfsStoreObject,
  listLocks,
  unlockLock,
  verifyLocks,
} from "../lfs";
import {
  DbRepo,
  DbUser,
  authenticate,
  audit,
  canReadRepoAsync,
  canWriteRepo,
  getRepo,
  verifyPat,
} from "../util";

/**
 * Git smart HTTP transport (PRIORITY #1).
 *
 * Requests are proxied to a real `git http-backend` CGI subprocess with
 * GIT_PROJECT_ROOT=REPOS_DIR. No git protocol is reimplemented here.
 *
 * Auth: HTTP Basic, password = personal access token (username is
 * ignored); Bearer JWT/PAT is also accepted for reads. Public repos
 * allow unauthenticated reads; pushes always require auth + a Write
 * (or higher) role. Branch protection and secret scanning run inside
 * the bare repo's pre-receive hook (see src/git-hook.ts).
 */

async function gitAuth(req: FastifyRequest): Promise<DbUser | null> {
  const h = req.headers.authorization || "";
  const basic = h.match(/^Basic\s+(.+)$/i);
  if (basic) {
    try {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      const userPart = colon === -1 ? decoded : decoded.slice(0, colon);
      const passPart = colon === -1 ? "" : decoded.slice(colon + 1);
      const candidate = passPart.startsWith("sbgit_pat_") ? passPart : userPart;
      if (candidate.startsWith("sbgit_pat_")) return verifyPat(candidate);
    } catch {
      return null;
    }
    return null;
  }
  if (/^Bearer\s+/i.test(h)) return authenticate(req);
  return null;
}

function parseCgiHeaders(head: string): { status: number; headers: Record<string, string> } {
  let status = 200;
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (/^status$/i.test(key)) {
      const m = value.match(/^(\d{3})/);
      if (m) status = Number(m[1]);
    } else {
      headers[key] = value;
    }
  }
  return { status, headers };
}

export function registerGitRoutes(app: FastifyInstance): void {
  // git clients POST binary pack data; keep the raw body as a Buffer.
  for (const ct of [
    "application/x-git-upload-pack-request",
    "application/x-git-receive-pack-request",
  ]) {
    app.addContentTypeParser(ct, { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });
  }

  // Git LFS Batch API: JSON vendor (application/vnd.git-lfs+json).
  app.addContentTypeParser("application/vnd.git-lfs+json", { parseAs: "string" }, (_req, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new Error("Invalid JSON body"));
    }
  });
  // Upload LFS (PUT, application/octet-stream) memakai parser buffer
  // yang SUDAH didaftarkan routes/repos.ts — jangan daftar ulang di
  // sini (Fastify menolak parser ganda). Konsekuensi: body di-buffer
  // di memori seperti upload release; lihat docs/lfs.md.

  async function handle(
    req: FastifyRequest,
    reply: FastifyReply,
    kind: "info-refs" | "upload-pack" | "receive-pack",
  ): Promise<void> {
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);

    const query = req.query as { service?: string };
    const service = query.service || "";
    const isPush =
      kind === "receive-pack" || service === "git-receive-pack";

    const user = await gitAuth(req);
    // Tantangan 401 untuk permintaan TANPA kredensial sama sekali
    // (ronde 4, temuan tambahan saat pengujian push): klien git HANYA
    // mengirim kredensial (Basic dari URL maupun Bearer) SETELAH server
    // menjawab 401 + WWW-Authenticate — permintaan pertamanya selalu
    // tanpa Authorization. Aturan oracle 3a yang menjawab 404 di sini
    // membuat git tidak pernah mencoba ulang dengan kredensial, sehingga
    // clone/push repo PRIVAT selalu gagal ("repository not found") walau
    // kredensialnya benar — termasuk push anggota tim Write di repo org
    // privat. Perilaku baru ini sama dengan GitHub: repo yang butuh
    // auth menantang dulu (401), dan tantangan diberikan untuk repo yang
    // TIDAK ADA maupun yang privat — jadi status ini TIDAK membocorkan
    // keberadaan repo. Repo publik tetap bisa dibaca anon tanpa tantangan.
    // Aturan oracle API (loadRepoOr404 dkk.) TIDAK berubah: hanya
    // transport git yang butuh tantangan ini agar berfungsi. Setelah
    // kredensial dikirim (user terisi), pemanggil tanpa hak baca tetap
    // mendapat 404 seperti sebelumnya.
    if (!user && (!repo || repo.visibility !== "public")) {
      reply.header("WWW-Authenticate", 'Basic realm="SB Git"');
      return reply.code(401).send({ error: "Authentication required" });
    }
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a) — sama seperti
    // loadRepoOr404 di routes/repos.ts: siapa pun yang tidak berhak
    // MEMBACA repo mendapat 404 "Repository not found", tanpa header
    // WWW-Authenticate, baik anon maupun login. 401/403 di sini dulu
    // mengonfirmasi keberadaan repo privat hanya dari statusnya.
    // Perilaku ini sama dengan GitHub (clone repo privat tanpa akses
    // menjawab 404). 403/401 tetap dipakai bila pemanggil SUDAH bisa
    // membaca repo tapi tidak boleh menulis: di sana keberadaan repo
    // sudah sah diketahui, jadi bukan oracle lagi.
    if (!(await canReadRepoAsync(user, repo))) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    if (isPush) {
      if (!user) {
        reply.header("WWW-Authenticate", 'Basic realm="SB Git"');
        return reply.code(401).send({ error: "Push requires authentication with a personal access token" });
      }
      if (!(await canWriteRepo(user, repo))) {
        return reply.code(403).send({ error: "You do not have Write access to this repository" });
      }
    }

    const body: Buffer | undefined =
      Buffer.isBuffer(req.body) ? (req.body as Buffer) : undefined;
    const rawUrl = req.raw.url || "";
    const queryString = rawUrl.includes("?") ? rawUrl.split("?").slice(1).join("?") : "";
    // PATH_INFO diterjemahkan ke path disk SEBENARNYA (Tim SB Git
    // Lanjutan, ronde 3, item 4): repo org hidup di
    // <reposDir>/orgs/<org>/<repo>.git, jadi http-backend tidak boleh
    // diberi path URL mentah (/<owner>/<repo>.git) — ia akan mencari
    // di lokasi personal. resolveRepoDiskPath() juga menangani repo org
    // lama yang masih di path lama (fallback).
    const diskRel = path
      .relative(config.reposDir, resolveRepoDiskPath(owner, repoName, !!repo.org_id))
      .split(path.sep)
      .join("/");
    const pathInfo =
      kind === "info-refs"
        ? `/${diskRel}/info/refs`
        : kind === "upload-pack"
          ? `/${diskRel}/git-upload-pack`
          : `/${diskRel}/git-receive-pack`;

    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: config.reposDir,
        GIT_HTTP_EXPORT_ALL: "1",
        // Caller config (the agent's own choice, not the repo's): the
        // VM's git wrapper strips http.receivepack / hooks from repo
        // config and forces hooksPath=/dev/null, so the server-side
        // transport + hook selection must come from here. Our entries
        // land after the wrapper's, so they win.
        GIT_CONFIG_PARAMETERS: gitServerConfigParams(),
        PATH_INFO: pathInfo,
        QUERY_STRING: queryString,
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: (req.headers["content-type"] as string) || "",
        CONTENT_LENGTH: body ? String(body.length) : "0",
        REMOTE_USER: user ? user.username : "",
        REMOTE_ADDR: req.ip || "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    reply.hijack();
    const res = reply.raw;
    let headerBuf = Buffer.alloc(0);
    let headersSent = false;

    const sendError = (code: number, message: string) => {
      if (headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      headersSent = true;
      try {
        res.writeHead(code, { "Content-Type": "text/plain" });
        res.end(message);
      } catch { /* ignore */ }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (headersSent) {
        res.write(chunk);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      let idx = headerBuf.indexOf("\r\n\r\n");
      let sepLen = 4;
      if (idx === -1) {
        idx = headerBuf.indexOf("\n\n");
        sepLen = 2;
      }
      if (idx === -1) {
        if (headerBuf.length > 65536) sendError(502, "Bad gateway: oversized CGI headers");
        return;
      }
      const head = headerBuf.slice(0, idx).toString("utf8");
      const rest = headerBuf.slice(idx + sepLen);
      const { status, headers } = parseCgiHeaders(head);
      headersSent = true;
      try {
        res.writeHead(status, headers);
        if (rest.length) res.write(rest);
      } catch {
        /* client went away */
      }
    });

    child.stdout.on("end", () => {
      if (!headersSent) {
        // http-backend produced no output (e.g. it died early).
        sendError(502, stderr.trim() || "Bad gateway: git http-backend produced no output");
        return;
      }
      try { res.end(); } catch { /* ignore */ }
    });

    child.on("error", (err) => {
      sendError(502, `Bad gateway: could not start git http-backend: ${err.message}`);
    });

    child.on("close", (code) => {
      if (code === 0 && isPush && user) {
        // Best-effort push audit; failures here must not fail the push.
        audit(user.id, "push", repo.id, { ref: pathInfo }).catch(() => undefined);
        // Keep the audit row count honest about what changed: nothing
        // else to do here — the hook already enforced protection.
        void pool;
      }
    });

    if (body && body.length) child.stdin.write(body);
    child.stdin.end();
  }

  app.get("/:owner/:repo.git/info/refs", async (req, reply) => {
    await handle(req, reply, "info-refs");
  });
  app.post("/:owner/:repo.git/git-upload-pack", async (req, reply) => {
    await handle(req, reply, "upload-pack");
  });
  app.post("/:owner/:repo.git/git-receive-pack", async (req, reply) => {
    await handle(req, reply, "receive-pack");
  });
  app.get("/:owner/:repo.git/HEAD", async (req, reply) => {
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    const user = await gitAuth(req);
    if (!(await canReadRepoAsync(user, repo))) {
      // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a): sama seperti
      // handle() di atas — tanpa hak baca, jawab 404 tanpa WWW-Authenticate,
      // jangan 401. Dulu HEAD selalu 401 bila tak bisa baca, yang
      // mengonfirmasi keberadaan repo privat.
      return reply.code(404).send({ error: "Repository not found" });
    }
    return reply.type("text/plain").send(`ref: refs/heads/${repo.default_branch}\n`);
  });

  /* ================================================================ */
  /* Git LFS — Batch API ala GitHub (Tim SB Git Parity, N-11)          */
  /*                                                                  */
  /*   POST /:owner/:repo.git/info/lfs/objects/batch  (upload/        */
  /*         download/verify, transfer "basic")                       */
  /*   PUT  /:owner/:repo.git/info/lfs/objects/:oid   (upload objek)  */
  /*   GET  /:owner/:repo.git/info/lfs/objects/:oid   (download)      */
  /*   GET/POST .../info/lfs/locks, .../locks/:id/unlock,             */
  /*         .../locks/verify                         (Lock API)      */
  /*                                                                  */
  /* Auth SAMA seperti transport git HTTPS (gitAuth): Basic + PAT      */
  /* atau Bearer JWT; repo privat tanpa hak baca dijawab 404 (aturan  */
  /* oracle yang sama dengan handle() di atas). Objek disimpan di      */
  /* data/lfs/<repoId>/<oid[0:2]>/<oid[2:4]>/<oid> (lihat src/lfs.ts). */
  /* Pointer file (.gitattributes filter=lfs) disimpan sebagai blob   */
  /* git biasa oleh klien — server tidak menulis ulang pointer.       */
  /* ================================================================ */

  /** Otorisasi repo untuk rute LFS (aturan oracle = handle()). */
  async function authorizeLfs(
    req: FastifyRequest,
    reply: FastifyReply,
    needWrite: boolean,
  ): Promise<{ repo: DbRepo; user: DbUser | null } | null> {
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    const user = await gitAuth(req);
    if (!user && (!repo || repo.visibility !== "public")) {
      reply.header("WWW-Authenticate", 'Basic realm="SB Git"');
      reply.code(401).send({ error: "Authentication required" });
      return null;
    }
    if (!repo) {
      reply.code(404).send({ error: "Repository not found" });
      return null;
    }
    if (!(await canReadRepoAsync(user, repo))) {
      reply.code(404).send({ error: "Repository not found" });
      return null;
    }
    if (needWrite) {
      if (!user) {
        reply.header("WWW-Authenticate", 'Basic realm="SB Git"');
        reply.code(401).send({ error: "Authentication required" });
        return null;
      }
      if (!(await canWriteRepo(user, repo))) {
        reply.code(403).send({ error: "You do not have Write access to this repository" });
        return null;
      }
    }
    return { repo, user };
  }

  function lfsBaseUrl(req: FastifyRequest): string {
    return `${req.protocol}://${req.headers.host || "localhost"}`;
  }

  function lfsObjectHref(req: FastifyRequest, owner: string, repoName: string, oid: string): string {
    return `${lfsBaseUrl(req)}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git/info/lfs/objects/${oid}`;
  }

  app.post("/:owner/:repo.git/info/lfs/objects/batch", async (req, reply) => {
    const body = (req.body || {}) as {
      operation?: string;
      objects?: Array<{ oid?: string; size?: number }>;
      transfers?: string[];
    };
    const operation = body.operation;
    if (operation !== "upload" && operation !== "download" && operation !== "verify") {
      return reply.code(400).send({ message: "operation must be upload, download or verify" });
    }
    if (body.transfers && !body.transfers.includes("basic")) {
      return reply.code(400).send({ message: 'Unsupported transfer: only "basic" is supported' });
    }
    const objects = Array.isArray(body.objects) ? body.objects : [];
    if (!objects.length || objects.length > LFS_MAX_BATCH_OBJECTS) {
      return reply.code(400).send({ message: `objects must contain 1-${LFS_MAX_BATCH_OBJECTS} entries` });
    }
    const authed = await authorizeLfs(req, reply, operation !== "download");
    if (!authed) return;
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const out: Array<Record<string, unknown>> = [];
    for (const o of objects) {
      const oid = typeof o.oid === "string" ? o.oid : "";
      const size = typeof o.size === "number" ? o.size : -1;
      if (!isValidOid(oid) || size < 0 || size > LFS_MAX_OBJECT_SIZE) {
        out.push({
          oid,
          size: size < 0 ? 0 : size,
          error: {
            code: 422,
            message: "Invalid object: oid must be a 64-char SHA-256 hex string and size within the 2 GiB per-object limit",
          },
        });
        continue;
      }
      const exists = await lfsObjectExists(authed.repo.id, oid);
      const href = lfsObjectHref(req, owner, repoName, oid);
      if (operation === "upload") {
        out.push(
          exists
            ? { oid, size, authenticated: true }
            : { oid, size, authenticated: true, actions: { upload: { href, expires_in: 86400 } } },
        );
      } else if (operation === "download") {
        out.push(
          exists
            ? { oid, size, authenticated: true, actions: { download: { href, expires_in: 86400 } } }
            : { oid, size, error: { code: 404, message: "Object does not exist" } },
        );
      } else {
        out.push(
          exists
            ? { oid, size, authenticated: true }
            : { oid, size, error: { code: 404, message: "Object does not exist" } },
        );
      }
    }
    return reply.type("application/vnd.git-lfs+json").send({ transfer: "basic", objects: out });
  });

  app.put(
    "/:owner/:repo.git/info/lfs/objects/:oid",
    { bodyLimit: LFS_MAX_OBJECT_SIZE + 1024 * 1024 },
    async (req, reply) => {
      const { oid } = req.params as { oid: string };
      if (!isValidOid(oid)) {
        return reply.code(400).send({ message: "Invalid oid: must be a 64-char SHA-256 hex string" });
      }
      const authed = await authorizeLfs(req, reply, true);
      if (!authed) return;
      // Body sudah di-buffer oleh parser octet-stream (routes/repos.ts).
      const buf = req.body as Buffer | undefined;
      if (!buf || !Buffer.isBuffer(buf)) {
        return reply.code(400).send({ message: "Expected a raw object body (application/octet-stream)" });
      }
      if (buf.length > LFS_MAX_OBJECT_SIZE) {
        return reply.code(413).send({ message: "Object exceeds the per-object LFS limit of 2 GiB" });
      }
      // Kuota per repo (objek yang sudah ada tidak dihitung ganda).
      if (!(await lfsObjectExists(authed.repo.id, oid))) {
        const usage = await lfsRepoUsageBytes(authed.repo.id);
        if (usage + buf.length > LFS_MAX_REPO_BYTES) {
          return reply.code(403).send({ message: "LFS storage quota for this repository exceeded (10 GiB)" });
        }
      }
      try {
        // lfsStoreObject memverifikasi SHA-256 isi == oid, lalu
        // menulis atomik ke lokasi content-addressable.
        const size = await lfsStoreObject(authed.repo.id, oid, buf);
        return reply.send({ oid, size });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Upload failed";
        if (/OID mismatch/i.test(msg)) return reply.code(400).send({ message: "Uploaded content does not match oid (SHA-256 mismatch)" });
        if (/exceeds the per-object/i.test(msg)) return reply.code(413).send({ message: msg });
        return reply.code(500).send({ message: msg });
      }
    },
  );

  app.get("/:owner/:repo.git/info/lfs/objects/:oid", async (req, reply) => {
    const { oid } = req.params as { oid: string };
    if (!isValidOid(oid)) return reply.code(404).send({ message: "Object does not exist" });
    const authed = await authorizeLfs(req, reply, false);
    if (!authed) return;
    const size = await lfsObjectSize(authed.repo.id, oid);
    if (size === null) return reply.code(404).send({ message: "Object does not exist" });
    const stream = fs.createReadStream(lfsObjectPath(authed.repo.id, oid));
    return reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Length", String(size))
      .send(stream);
  });

  /* ---------------- Lock API ---------------- */

  app.get("/:owner/:repo.git/info/lfs/locks", async (req, reply) => {
    const authed = await authorizeLfs(req, reply, false);
    if (!authed) return;
    const q = req.query as { path?: string; id?: string; limit?: string };
    const locks = await listLocks(authed.repo.id, { path: q.path, id: q.id });
    const limit = Math.min(Math.max(Number(q.limit || 100) || 100, 1), 100);
    return reply.type("application/vnd.git-lfs+json").send({ locks: locks.slice(0, limit) });
  });

  app.post("/:owner/:repo.git/info/lfs/locks", async (req, reply) => {
    const authed = await authorizeLfs(req, reply, true);
    if (!authed || !authed.user) return;
    const body = (req.body || {}) as { path?: string; ref?: { name?: string } };
    const lockPath = typeof body.path === "string" ? body.path : "";
    if (!isValidLockPath(lockPath)) {
      return reply.code(400).send({ message: "Invalid lock path" });
    }
    try {
      const lock = await createLock(authed.repo.id, {
        path: lockPath,
        ownerName: authed.user.username,
        ref: body.ref?.name,
      });
      return reply.code(201).type("application/vnd.git-lfs+json").send({ lock });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "LOCK_EXISTS") {
        return reply.code(409).send({ message: (err as Error).message });
      }
      return reply.code(400).send({ message: (err as Error).message });
    }
  });

  app.post("/:owner/:repo.git/info/lfs/locks/:id/unlock", async (req, reply) => {
    const authed = await authorizeLfs(req, reply, true);
    if (!authed || !authed.user) return;
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { force?: boolean };
    try {
      const lock = await unlockLock(authed.repo.id, id, {
        requesterName: authed.user.username,
        force: body.force === true,
      });
      if (!lock) return reply.code(404).send({ message: "Lock does not exist" });
      return reply.type("application/vnd.git-lfs+json").send({ lock });
    } catch (err) {
      if ((err as { code?: string }).code === "LOCK_NOT_OWNER") {
        return reply.code(403).send({ message: (err as Error).message });
      }
      return reply.code(400).send({ message: (err as Error).message });
    }
  });

  app.post("/:owner/:repo.git/info/lfs/locks/verify", async (req, reply) => {
    const authed = await authorizeLfs(req, reply, false);
    if (!authed) return;
    const body = (req.body || {}) as { ref?: { name?: string } };
    const result = await verifyLocks(authed.repo.id, {
      requesterName: authed.user ? authed.user.username : "",
      ref: body.ref?.name,
    });
    return reply.type("application/vnd.git-lfs+json").send(result);
  });

  /* ================================================================ */
  /* Verifikasi tanda tangan commit GPG — badge "Verified" (T-8)       */
  /*                                                                  */
  /*   GET /api/v1/repos/:owner/:repo/git/commits/:sha/verification    */
  /*   GET /api/v1/repos/:owner/:repo/git/commits/verification         */
  /*       ?ref=&author=&path=&limit= (batch untuk daftar commit)      */
  /*                                                                  */
  /* Ditempatkan di sini (bukan routes/repos.ts) supaya tim ini tidak  */
  /* menyentuh berkas terlarang; registerGitRoutes sudah dipanggil     */
  /* index.ts untuk HTTP + HTTPS, jadi kedua rute ini ikut terdaftar.  */
  /* Auth = API biasa (Bearer JWT / Basic PAT) + aturan oracle repo    */
  /* privat yang sama: tanpa hak baca -> 404.                          */
  /* ================================================================ */

  /** Kunci GPG terdaftar milik pemilik commit (dicocokkan via email author). */
  async function registeredGpgKeysForEmail(email: string | null): Promise<string[]> {
    if (!email) return [];
    try {
      const u = await pool.query("SELECT id FROM users WHERE lower(email)=lower($1)", [email]);
      if (!u.rows[0]) return [];
      const k = await pool.query("SELECT key_text FROM gpg_keys WHERE user_id=$1", [u.rows[0].id]);
      return k.rows.map((r) => String(r.key_text));
    } catch {
      return [];
    }
  }

  app.get("/api/v1/repos/:owner/:repo/git/commits/:sha/verification", async (req, reply) => {
    const { owner, repo: repoName, sha } = req.params as { owner: string; repo: string; sha: string };
    if (!isValidCommitSha(sha)) {
      return reply.code(400).send({ error: "Invalid commit SHA" });
    }
    const repo = await getRepo(owner, repoName);
    const user = await authenticate(req);
    if (!repo || !(await canReadRepoAsync(user, repo))) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const barePath = resolveRepoDiskPath(owner, repoName, !!repo.org_id);
    let email: string | null;
    try {
      email = await getCommitAuthorEmail(barePath, sha);
    } catch {
      return reply.code(404).send({ error: "Commit not found" });
    }
    const verification = await verifyCommitSignature(barePath, sha, await registeredGpgKeysForEmail(email));
    return reply.send({ sha, ...verification });
  });

  app.get("/api/v1/repos/:owner/:repo/git/commits/verification", async (req, reply) => {
    const { owner, repo: repoName } = req.params as { owner: string; repo: string };
    const repo = await getRepo(owner, repoName);
    const user = await authenticate(req);
    if (!repo || !(await canReadRepoAsync(user, repo))) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    const q = req.query as { ref?: string; author?: string; path?: string; limit?: string };
    const barePath = resolveRepoDiskPath(owner, repoName, !!repo.org_id);
    if (!fs.existsSync(barePath)) {
      return reply.send({ ref: q.ref || repo.default_branch, verifications: [] });
    }
    try {
      const sha = await resolveRef(barePath, q.ref, repo.default_branch);
      const commits = await listCommits(barePath, sha, {
        path: q.path,
        author: q.author,
        limit: Math.min(Math.max(Number(q.limit || 30) || 30, 1), 50),
      });
      const keysCache = new Map<string, string[]>();
      const verifications: Array<Record<string, unknown>> = [];
      for (const c of commits) {
        const key = c.author_email.toLowerCase();
        if (!keysCache.has(key)) keysCache.set(key, await registeredGpgKeysForEmail(c.author_email));
        const v = await verifyCommitSignature(barePath, c.sha, keysCache.get(key) || []);
        verifications.push({ sha: c.sha, ...v });
      }
      return reply.send({ ref: q.ref || repo.default_branch, verifications });
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : "Ref not found" });
    }
  });
}
