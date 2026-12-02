/**
 * SB Git — Releases + assets (collab agent).
 * Assets stored on disk under data/releases/<release-id>/; each file
 * < 2 GiB, max 1000 assets per release.
 */
import * as fs from "fs";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import { config } from "../env";
import {
  badRequest, forbidden, notFound, requireRepoRead, requireRepoRole, git, gitOk,
  refSha, repoBarePath, logActivity, dispatchWebhooks,
} from "../collab-shared";
import { triggerReleaseRuns, triggerCreateRuns, type TriggerRepo } from "../actions-trigger";

const MAX_ASSETS = 1000;
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

function assetsDir(releaseId: string): string {
  return path.join(config.releasesDir, releaseId);
}

/**
 * Minimal multipart/form-data parser (single file field). SB Git has no
 * @fastify/multipart dependency, so small uploads are parsed here;
 * large uploads should use application/octet-stream with ?filename=.
 * Returns { filename, contentType, data } or null when no file part found.
 */
function parseMultipart(body: Buffer, contentType: string): { filename: string; contentType: string; data: Buffer } | null {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) return null;
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  let start = body.indexOf(boundary);
  if (start < 0) return null;
  start += boundary.length;
  if (body[start] === 13 && body[start + 1] === 10) start += 2;
  const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), start);
  if (headerEnd < 0) return null;
  const headers = body.subarray(start, headerEnd).toString("utf8");
  const fn = headers.match(/filename="([^"]+)"/) || headers.match(/filename=([^;\r\n]+)/);
  if (!fn) return null;
  const ct = headers.match(/Content-Type:\s*([^\r\n]+)/i);
  const dataStart = headerEnd + 4;
  let dataEnd = body.indexOf(boundary, dataStart);
  if (dataEnd < 0) dataEnd = body.length;
  // Strip trailing CRLF before the boundary.
  if (body[dataEnd - 2] === 13 && body[dataEnd - 1] === 10) dataEnd -= 2;
  return { filename: path.basename(fn[1]), contentType: (ct ? ct[1].trim() : "application/octet-stream"), data: body.subarray(dataStart, dataEnd) };
}

export function registerReleaseRoutes(app: FastifyInstance): void {
  // Asset uploads arrive as raw buffers (multipart parsed manually in
  // parseMultipart, or octet-stream). Fastify has no parser for these
  // content types by default, so register buffer parsers here.
  if (!(app as unknown as { _sbgitRawParser?: boolean })._sbgitRawParser) {
    (app as unknown as { _sbgitRawParser?: boolean })._sbgitRawParser = true;
    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    app.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  }

  app.get("/api/v1/repos/:owner/:repo/releases", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT r.*, u.username AS author,
              (SELECT count(*)::int FROM release_assets a WHERE a.release_id=r.id) AS assets
         FROM releases r JOIN users u ON u.id=r.author_id
        WHERE r.repo_id=$1 ORDER BY r.created_at DESC`,
      [repo.id],
    );
    return { releases: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/releases", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    // R-8 (integrasi): repo arsip read-only — release baru ditolak.
    if (repo.archived) throw forbidden("This repository has been archived. You can still view it, but you cannot push or make changes. Unarchive it in Settings to resume work.");
    const b = (req.body || {}) as { tag_name?: string; name?: string; body?: string; draft?: boolean; prerelease?: boolean; target_commitish?: string };
    if (!b.tag_name) throw badRequest("tag_name is required");
    if (!/^[A-Za-z0-9._/-]+$/.test(b.tag_name)) throw badRequest("invalid tag_name");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const target = b.target_commitish || repo.default_branch;
    const targetRef = target.startsWith("refs/") ? target : `refs/heads/${target}`;
    if (!(await gitOk(["rev-parse", "--verify", "--quiet", targetRef], bare))) {
      throw badRequest(`target not found: ${target}`);
    }
    const tagRef = `refs/tags/${b.tag_name}`;
    let tagCreated = false;
    if (!(await gitOk(["rev-parse", "--verify", "--quiet", tagRef], bare))) {
      await git(["tag", b.tag_name, targetRef], bare);
      tagCreated = true;
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO releases (repo_id, tag_name, name, body, draft, prerelease, author_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [repo.id, b.tag_name, b.name || b.tag_name, b.body || "", !!b.draft, !!b.prerelease, user.id],
      );
      await logActivity(repo.id, user.id, "release_created", `Release ${b.tag_name} created`, { tag: b.tag_name });
      await dispatchWebhooks(repo.id, "release", { action: "published", release: rows[0], repository: `${repo.owner_name}/${repo.name}` });
      // Actions (Tim SB Git Parity, A-5): `release` event (draft =
      // `created`, otherwise `published`) + `create` event when the
      // tag itself is new. Best-effort: a trigger failure must not
      // fail the release that already landed.
      try {
        const triggerRepo: TriggerRepo = { id: repo.id, owner: repo.owner_name, name: repo.name, isOrg: !!repo.org_id, defaultBranch: repo.default_branch };
        const headSha = (await refSha(bare, targetRef)) || "";
        await triggerReleaseRuns({ repo: triggerRepo, tagName: b.tag_name, headSha, type: b.draft ? "created" : "published", actorId: user.id });
        if (tagCreated) await triggerCreateRuns({ repo: triggerRepo, ref: tagRef, refType: "tag", headSha, actorId: user.id });
      } catch { /* best-effort */ }
      return { release: rows[0] };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw badRequest(`release already exists for tag ${b.tag_name}`);
      throw err;
    }
  });

  app.get("/api/v1/repos/:owner/:repo/releases/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT * FROM releases WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("release not found");
    const assets = await pool.query(
      "SELECT id, filename, size_bytes, content_type, created_at FROM release_assets WHERE release_id=$1 ORDER BY created_at",
      [p.id],
    );
    return { release: { ...rows[0], assets: assets.rows } };
  });

  app.patch("/api/v1/repos/:owner/:repo/releases/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { name?: string; body?: string; draft?: boolean; prerelease?: boolean };
    const { rows } = await pool.query(
      `UPDATE releases SET name=COALESCE($2,name), body=COALESCE($3,body),
         draft=COALESCE($4,draft), prerelease=COALESCE($5,prerelease), updated_at=now()
       WHERE id=$1 AND repo_id=$6 RETURNING *`,
      [p.id, b.name || null, b.body ?? null, b.draft ?? null, b.prerelease ?? null, repo.id],
    );
    if (!rows.length) throw notFound("release not found");
    return { release: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/releases/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT id FROM releases WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("release not found");
    await pool.query("DELETE FROM releases WHERE id=$1", [p.id]);
    await fs.promises.rm(assetsDir(p.id), { recursive: true, force: true }).catch(() => undefined);
    return { ok: true };
  });

  app.post("/api/v1/repos/:owner/:repo/releases/:id/assets", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT id FROM releases WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("release not found");
    const count = await pool.query("SELECT count(*)::int AS c FROM release_assets WHERE release_id=$1", [p.id]);
    if (count.rows[0].c >= MAX_ASSETS) throw badRequest(`release already has the maximum of ${MAX_ASSETS} assets`);
    // Accept multipart/form-data (file field) or raw application/octet-stream
    // with ?filename=. Body is read as a raw buffer either way.
    const raw = req.body as Buffer | Record<string, unknown>;
    if (!Buffer.isBuffer(raw)) throw badRequest("upload a file body (multipart/form-data or application/octet-stream with ?filename=)");
    if (raw.length >= MAX_FILE_BYTES) throw badRequest("asset exceeds the 2 GiB limit");
    const ct = String(req.headers["content-type"] || "");
    let filename: string;
    let contentType = "application/octet-stream";
    let data: Buffer;
    if (ct.includes("multipart/form-data")) {
      const parsed = parseMultipart(raw, ct);
      if (!parsed) throw badRequest("no file part found in multipart upload");
      filename = parsed.filename; contentType = parsed.contentType; data = parsed.data;
    } else {
      const q = req.query as { filename?: string };
      filename = (q.filename || (req.headers["x-filename"] as string) || "").trim();
      if (!filename) throw badRequest("filename is required (?filename= or X-Filename header) for raw uploads");
      filename = path.basename(filename);
      contentType = ct.split(";")[0].trim() || "application/octet-stream";
      data = raw;
    }
    const dir = assetsDir(p.id);
    await fs.promises.mkdir(dir, { recursive: true });
    const dest = path.join(dir, filename);
    await fs.promises.writeFile(dest, data);
    const { rows: a } = await pool.query(
      `INSERT INTO release_assets (release_id, filename, size_bytes, content_type, storage_path)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, filename, size_bytes, content_type, created_at`,
      [p.id, filename, data.length, contentType, dest],
    );
    void user;
    return { asset: a[0] };
  });

  app.get("/api/v1/repos/:owner/:repo/releases/:id/assets/:aid/download", async (req, reply) => {
    const p = req.params as { owner: string; repo: string; id: string; aid: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT a.* FROM release_assets a JOIN releases r ON r.id=a.release_id
        WHERE a.id=$1 AND a.release_id=$2 AND r.repo_id=$3`,
      [p.aid, p.id, repo.id],
    );
    if (!rows.length) throw notFound("asset not found");
    const asset = rows[0];
    if (!fs.existsSync(asset.storage_path)) throw notFound("asset file missing on disk");
    reply.header("Content-Type", asset.content_type);
    reply.header("Content-Disposition", `attachment; filename="${asset.filename}"`);
    reply.header("Content-Length", String(asset.size_bytes));
    return reply.send(fs.createReadStream(asset.storage_path));
  });

  app.delete("/api/v1/repos/:owner/:repo/releases/:id/assets/:aid", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string; aid: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query(
      `SELECT a.* FROM release_assets a JOIN releases r ON r.id=a.release_id
        WHERE a.id=$1 AND a.release_id=$2 AND r.repo_id=$3`,
      [p.aid, p.id, repo.id],
    );
    if (!rows.length) throw notFound("asset not found");
    await pool.query("DELETE FROM release_assets WHERE id=$1", [p.aid]);
    await fs.promises.rm(rows[0].storage_path, { force: true }).catch(() => undefined);
    return { ok: true };
  });
}
