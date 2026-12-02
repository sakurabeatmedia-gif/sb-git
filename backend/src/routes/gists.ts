/**
 * SB Git — Gists (collab agent). Each gist is a tiny bare repo under
 * data/repos/_gists/<gist-id>.git; revisions are real git commits.
 * Public gists are readable by anyone; secret gists only by the owner
 * (and anyone with the id — same honesty level as GitHub secret gists).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { pool, config } from "../collab-shared";
import {
  badRequest, forbidden, notFound, requireAuth, optionalAuth, git, gitOk,
  authorEmailForUser,
} from "../collab-shared";

function gistBarePath(id: string): string {
  return path.join(config.reposDir, "_gists", `${id}.git`);
}

interface GistFile { filename: string; content: string }

function validateFiles(files: unknown): GistFile[] {
  if (!files || typeof files !== "object") throw badRequest("files is required");
  const arr: GistFile[] = [];
  if (Array.isArray(files)) {
    for (const f of files as Record<string, unknown>[]) {
      if (!f.filename || typeof f.content !== "string") throw badRequest("each file needs filename and content");
      arr.push({ filename: String(f.filename), content: f.content });
    }
  } else {
    for (const [filename, v] of Object.entries(files as Record<string, unknown>)) {
      const content = typeof v === "string" ? v : (v as Record<string, unknown>)?.content;
      if (typeof content !== "string") throw badRequest(`file ${filename} needs content`);
      arr.push({ filename, content });
    }
  }
  if (!arr.length) throw badRequest("at least one file is required");
  for (const f of arr) {
    if (f.filename.includes("/") || f.filename.includes("\\") || f.filename === "." || f.filename === "..") {
      throw badRequest(`invalid filename: ${f.filename}`);
    }
  }
  return arr;
}

async function writeGistCommit(id: string, files: GistFile[], user: { username: string; email: string }, message: string): Promise<string> {
  const bare = gistBarePath(id);
  if (!fs.existsSync(bare)) {
    await fs.promises.mkdir(path.dirname(bare), { recursive: true });
    await git(["init", "--bare", "--initial-branch=main", bare]);
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-gist-"));
  try {
    await git(["clone", "--quiet", bare, dir]);
    await git(["config", "user.name", user.username], dir);
    // RENDAH-3 (ronde 4): commit gist memakai alamat noreply bila opt-in.
    await git(["config", "user.email", await authorEmailForUser(user)], dir);
    // Remove files that are no longer present.
    const { stdout } = await git(["ls-tree", "-r", "--name-only", "HEAD"], dir).catch(() => ({ stdout: "", stderr: "" }));
    for (const old of stdout.split("\n").filter(Boolean)) {
      if (!files.some((f) => f.filename === old)) await git(["rm", "--quiet", "--cached", old], dir).catch(() => undefined);
      if (!files.some((f) => f.filename === old)) await fs.promises.rm(path.join(dir, old), { force: true }).catch(() => undefined);
    }
    for (const f of files) {
      await fs.promises.writeFile(path.join(dir, f.filename), f.content);
      await git(["add", f.filename], dir);
    }
    const status = await git(["status", "--porcelain"], dir);
    if (!status.stdout.trim()) {
      const { stdout: sha } = await git(["rev-parse", "HEAD"], dir).catch(() => ({ stdout: "", stderr: "" }));
      return sha.trim();
    }
    await git(["commit", "-m", message], dir);
    await git(["push", "--quiet", "origin", "main:main"], dir);
    const { stdout: sha } = await git(["rev-parse", "HEAD"], dir);
    return sha.trim();
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function gistFiles(id: string): Promise<GistFile[]> {
  const bare = gistBarePath(id);
  if (!fs.existsSync(bare)) return [];
  const hasHead = await gitOk(["rev-parse", "--verify", "--quiet", "HEAD"], bare);
  if (!hasHead) return [];
  const { stdout } = await git(["ls-tree", "-r", "--name-only", "HEAD"], bare);
  const out: GistFile[] = [];
  for (const name of stdout.split("\n").filter(Boolean)) {
    const { stdout: content } = await git(["show", `HEAD:${name}`], bare);
    out.push({ filename: name, content });
  }
  return out;
}

async function gistJson(id: string, row: Record<string, unknown>, viewerId: string | null): Promise<Record<string, unknown>> {
  const owner = await pool.query("SELECT username FROM users WHERE id=$1", [row.owner_id]);
  const stars = await pool.query("SELECT count(*)::int AS c FROM gist_stars WHERE gist_id=$1", [id]);
  const starred = viewerId
    ? (await pool.query("SELECT 1 FROM gist_stars WHERE gist_id=$1 AND user_id=$2", [id, viewerId])).rows.length > 0
    : false;
  const comments = await pool.query("SELECT count(*)::int AS c FROM gist_comments WHERE gist_id=$1", [id]);
  const forks = await pool.query("SELECT count(*)::int AS c FROM gists WHERE forked_from=$1", [id]);
  return {
    id: row.id, description: row.description, public: row.public,
    owner: owner.rows[0]?.username || null, files: await gistFiles(id),
    stars: stars.rows[0].c, starred, comments: comments.rows[0].c, forks: forks.rows[0].c,
    forked_from: row.forked_from, created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function registerGistRoutes(app: FastifyInstance): void {
  app.get("/api/v1/gists", async (req) => {
    const user = await optionalAuth(req);
    const q = req.query as { limit?: string };
    const { rows } = await pool.query(
      `SELECT * FROM gists WHERE public = true OR owner_id = $1 ORDER BY updated_at DESC LIMIT $2`,
      [user ? user.id : null, Math.min(Number(q.limit) || 30, 100)],
    );
    return { gists: await Promise.all(rows.map((r) => gistJson(r.id, r, user ? user.id : null))) };
  });

  app.post("/api/v1/gists", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { description?: string; public?: boolean; files?: unknown };
    const files = validateFiles(b.files);
    const { rows } = await pool.query(
      "INSERT INTO gists (owner_id, description, public) VALUES ($1,$2,$3) RETURNING *",
      [user.id, b.description || "", b.public !== false],
    );
    await writeGistCommit(rows[0].id, files, user, "Create gist");
    return { gist: await gistJson(rows[0].id, rows[0], user.id) };
  });

  app.get("/api/v1/gists/:id", async (req) => {
    const p = req.params as { id: string };
    const user = await optionalAuth(req);
    const { rows } = await pool.query("SELECT * FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (!rows[0].public && (!user || user.id !== rows[0].owner_id)) throw notFound("gist not found");
    return { gist: await gistJson(p.id, rows[0], user ? user.id : null) };
  });

  app.patch("/api/v1/gists/:id", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const b = (req.body || {}) as { description?: string; public?: boolean; files?: unknown };
    const { rows } = await pool.query("SELECT * FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (rows[0].owner_id !== user.id) throw forbidden("only the gist owner can edit it");
    const files = b.files !== undefined ? validateFiles(b.files) : null;
    if (files) await writeGistCommit(p.id, files, user, "Update gist");
    const { rows: upd } = await pool.query(
      `UPDATE gists SET description=COALESCE($2,description), public=COALESCE($3,public), updated_at=now()
       WHERE id=$1 RETURNING *`,
      [p.id, b.description ?? null, b.public ?? null],
    );
    return { gist: await gistJson(p.id, upd[0], user.id) };
  });

  app.delete("/api/v1/gists/:id", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const { rows } = await pool.query("SELECT owner_id FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (rows[0].owner_id !== user.id) throw forbidden("only the gist owner can delete it");
    await pool.query("DELETE FROM gists WHERE id=$1", [p.id]);
    await fs.promises.rm(gistBarePath(p.id), { recursive: true, force: true }).catch(() => undefined);
    return { ok: true };
  });

  app.get("/api/v1/gists/:id/revisions", async (req) => {
    const p = req.params as { id: string };
    const user = await optionalAuth(req);
    const { rows } = await pool.query("SELECT * FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (!rows[0].public && (!user || user.id !== rows[0].owner_id)) throw notFound("gist not found");
    const bare = gistBarePath(p.id);
    const { stdout } = await git(["log", "--format=%H%x00%an%x00%at%x00%s", "HEAD"], bare).catch(() => ({ stdout: "", stderr: "" }));
    return {
      revisions: stdout.split("\n").filter(Boolean).map((line) => {
        const [sha, author, at, subject] = line.split("\x00");
        return { sha, author, date: new Date(Number(at) * 1000).toISOString(), message: subject };
      }),
    };
  });

  app.post("/api/v1/gists/:id/fork", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const { rows } = await pool.query("SELECT * FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (!rows[0].public && user.id !== rows[0].owner_id) throw notFound("gist not found");
    const files = await gistFiles(p.id);
    const { rows: nr } = await pool.query(
      "INSERT INTO gists (owner_id, description, public, forked_from) VALUES ($1,$2,$3,$4) RETURNING *",
      [user.id, rows[0].description, rows[0].public, p.id],
    );
    await writeGistCommit(nr[0].id, files, user, `Fork of ${p.id}`);
    return { gist: await gistJson(nr[0].id, nr[0], user.id) };
  });

  app.post("/api/v1/gists/:id/star", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const { rows } = await pool.query("SELECT id FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    await pool.query("INSERT INTO gist_stars (gist_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [p.id, user.id]);
    return { ok: true, starred: true };
  });

  app.delete("/api/v1/gists/:id/star", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    await pool.query("DELETE FROM gist_stars WHERE gist_id=$1 AND user_id=$2", [p.id, user.id]);
    return { ok: true, starred: false };
  });

  app.get("/api/v1/gists/:id/comments", async (req) => {
    const p = req.params as { id: string };
    const user = await optionalAuth(req);
    const { rows } = await pool.query("SELECT * FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    if (!rows[0].public && (!user || user.id !== rows[0].owner_id)) throw notFound("gist not found");
    const comments = await pool.query(
      `SELECT c.*, u.username AS author FROM gist_comments c JOIN users u ON u.id=c.author_id
        WHERE c.gist_id=$1 ORDER BY c.created_at`, [p.id],
    );
    return { comments: comments.rows };
  });

  app.post("/api/v1/gists/:id/comments", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const b = (req.body || {}) as { body?: string };
    if (!b.body || !b.body.trim()) throw badRequest("body is required");
    const { rows } = await pool.query("SELECT id FROM gists WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("gist not found");
    const { rows: c } = await pool.query(
      "INSERT INTO gist_comments (gist_id, author_id, body) VALUES ($1,$2,$3) RETURNING *",
      [p.id, user.id, b.body],
    );
    return { comment: { ...c[0], author: user.username } };
  });

  app.get("/api/v1/users/:username/gists", async (req) => {
    const p = req.params as { username: string };
    const user = await optionalAuth(req);
    const { rows: uRows } = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [p.username]);
    if (!uRows.length) throw notFound("user not found");
    const { rows } = await pool.query(
      `SELECT * FROM gists WHERE owner_id=$1 AND (public=true OR owner_id=$2) ORDER BY updated_at DESC`,
      [uRows[0].id, user ? user.id : null],
    );
    return { gists: await Promise.all(rows.map((r) => gistJson(r.id, r, user ? user.id : null))) };
  });
}
