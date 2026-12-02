import * as path from "path";
import { spawn } from "child_process";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { config } from "../env";
import { gitServerConfigParams, resolveRepoDiskPath } from "../git";
import {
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
}
