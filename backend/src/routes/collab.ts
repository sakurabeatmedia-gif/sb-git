/**
 * SB Git — Notifications + Search (collab agent).
 * Search qualifiers: repo:, org:, user:, language:, label:, author:,
 * is:open|closed|merged, stars:>n. Code search = ripgrep over a shallow
 * checkout. Dengan repo:owner/name hasilnya scoped ke repo itu (seperti
 * dulu); TANPA repo: hasilnya global — semua repo yang bisa dilihat
 * pemanggil (publik + repo sendiri/org yang berhak), ala github.com.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireAuth, requireRepoRead, resolveRepo,
  git, repoBarePath, roleFor,
} from "../collab-shared";

interface Qualifiers {
  repo?: string; org?: string; user?: string; language?: string;
  label?: string; author?: string; state?: string; starsGt?: number; starsLt?: number;
  text: string;
}

export function parseQualifiers(q: string): Qualifiers {
  const out: Qualifiers = { text: "" };
  const words: string[] = [];
  for (const w of q.split(/\s+/).filter(Boolean)) {
    const m = w.match(/^([a-z]+):(.+)$/);
    if (!m) { words.push(w); continue; }
    const [, k, v] = m;
    if (k === "repo") out.repo = v;
    else if (k === "org") out.org = v;
    else if (k === "user") out.user = v;
    else if (k === "language") out.language = v;
    else if (k === "label") out.label = v;
    else if (k === "author") out.author = v;
    else if (k === "is" && ["open", "closed", "merged"].includes(v)) out.state = v;
    else if (k === "stars") {
      const sm = v.match(/^([<>]=?)(\d+)$/);
      if (sm) {
        if (sm[1].startsWith(">")) out.starsGt = Number(sm[2]);
        else out.starsLt = Number(sm[2]);
      }
    } else words.push(w);
  }
  out.text = words.join(" ");
  return out;
}

const LANG_EXT: Record<string, string[]> = {
  typescript: ["ts", "tsx"], javascript: ["js", "jsx", "mjs"], python: ["py"],
  go: ["go"], rust: ["rs"], java: ["java"], c: ["c", "h"], "c++": ["cpp", "cc", "hpp"],
  ruby: ["rb"], php: ["php"], shell: ["sh", "bash"], html: ["html"], css: ["css"],
  markdown: ["md"], json: ["json"], sql: ["sql"],
};

export interface CodeSearchHit { repo: string; path: string; line: number; text: string; }

/** Jumlah repo maks yang dipindai satu kueri code search global. */
export const MAX_GLOBAL_CODE_REPOS = 50;
/** Hitungan maks per repo pada code search global (total tetap dibatasi `limit`). */
export const MAX_CODE_HITS_PER_REPO = 10;

/**
 * Cari `term` di satu repo dengan ripgrep di atas clone dangkal
 * (depth 1, default branch) ke direktori temporer — pola yang sama
 * seperti code search scoped sebelumnya. Repo kosong / clone gagal
 * mengembalikan [] (bukan error) supaya satu repo rusak tidak
 * menggagalkan pencarian global.
 */
export async function searchCodeInRepo(
  repo: { owner_name: string; name: string; org_id?: string | null; default_branch: string },
  term: string,
  exts: string[] | undefined,
  maxHits: number,
): Promise<CodeSearchHit[]> {
  const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-code-"));
  try {
    await git(["clone", "--quiet", "--depth", "1", "--branch", repo.default_branch, bare, tmp], undefined).catch(async () => {
      await git(["clone", "--quiet", bare, tmp]);
    });
    const { execFile: ef } = await import("child_process");
    const rg = await new Promise<{ out: string }>((resolve) => {
      ef("rg", ["--line-number", "--no-heading", "--max-count", String(maxHits), ...(exts ? exts.flatMap((e) => ["-g", `*.${e}`]) : []), "--", term, tmp], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout2) => {
        resolve({ out: (stdout2 as unknown as string) || "" });
        void err;
      });
    });
    return rg.out.split("\n").filter(Boolean).slice(0, maxHits).map((line) => {
      const m = line.match(/^(.*?):(\d+):(.*)$/);
      if (!m) return null;
      return { repo: `${repo.owner_name}/${repo.name}`, path: path.relative(tmp, m[1]), line: Number(m[2]), text: m[3].trim().slice(0, 300) };
    }).filter((h): h is CodeSearchHit => h !== null);
  } catch {
    return [];
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function registerCollabRoutes(app: FastifyInstance): void {
  // ---------------- notifications ----------------
  app.get("/api/v1/notifications", async (req) => {
    const user = await requireAuth(req);
    const q = req.query as { unread?: string; reason?: string; repo?: string; group?: string; saved?: string; limit?: string; offset?: string };
    const where = ["n.user_id = $1"];
    const args: unknown[] = [user.id];
    if (q.unread === "true") where.push("n.is_read = false");
    if (q.unread === "false") where.push("n.is_read = true");
    if (q.reason) { where.push(`n.reason = $${args.length + 1}`); args.push(q.reason); }
    if (q.saved === "true") where.push("n.saved = true");
    if (q.repo) {
      const [o, r] = q.repo.split("/");
      if (o && r) {
        try {
          const repo = await resolveRepo(o, r);
          where.push(`n.repo_id = $${args.length + 1}`); args.push(repo.id);
        } catch { return { notifications: [], total: 0 }; }
      }
    }
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const { rows } = await pool.query(
      `SELECT n.*, COALESCE(u.username, o.slug) AS repo_owner, r.name AS repo_name, a.username AS actor
         FROM notifications n LEFT JOIN repos r ON r.id=n.repo_id
         LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
         LEFT JOIN users a ON a.id=n.actor_id
        WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, limit, offset],
    );
    const total = await pool.query(
      `SELECT count(*)::int AS c FROM notifications n WHERE ${where.join(" AND ")}`, args,
    );
    if (q.group === "repo") {
      const groups = new Map<string, { repo: string; count: number; unread: number; notifications: unknown[] }>();
      for (const n of rows) {
        const key = n.repo_id ? `${n.repo_owner}/${n.repo_name}` : "(no repo)";
        if (!groups.has(key)) groups.set(key, { repo: key, count: 0, unread: 0, notifications: [] });
        const g = groups.get(key)!;
        g.count++; if (!n.is_read) g.unread++; g.notifications.push(n);
      }
      return { groups: [...groups.values()], total: total.rows[0].c };
    }
    return { notifications: rows, total: total.rows[0].c };
  });

  app.patch("/api/v1/notifications/:id", async (req) => {
    const user = await requireAuth(req);
    const p = req.params as { id: string };
    const b = (req.body || {}) as { read?: boolean; saved?: boolean; done?: boolean };
    const { rows } = await pool.query("SELECT id FROM notifications WHERE id=$1 AND user_id=$2", [p.id, user.id]);
    if (!rows.length) throw notFound("notification not found");
    const read = b.read !== undefined ? b.read : b.done !== undefined ? b.done : undefined;
    const { rows: upd } = await pool.query(
      `UPDATE notifications SET is_read = COALESCE($2, is_read), saved = COALESCE($3, saved)
        WHERE id=$1 RETURNING *`,
      [p.id, read ?? null, b.saved ?? null],
    );
    return { notification: upd[0] };
  });

  app.post("/api/v1/notifications/read-all", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { repo?: string };
    if (b.repo) {
      const [o, r] = b.repo.split("/");
      if (o && r) {
        const repo = await resolveRepo(o, r);
        await pool.query("UPDATE notifications SET is_read=true WHERE user_id=$1 AND repo_id=$2", [user.id, repo.id]);
        return { ok: true };
      }
    }
    await pool.query("UPDATE notifications SET is_read=true WHERE user_id=$1", [user.id]);
    return { ok: true };
  });

  app.post("/api/v1/notifications/triage", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { ids?: string[]; action?: string };
    if (!Array.isArray(b.ids) || !b.ids.length) throw badRequest("ids is required");
    if (!["read", "unread", "save", "unsave", "done"].includes(b.action || "")) throw badRequest("action must be read, unread, save, unsave or done");
    const set =
      b.action === "read" || b.action === "done" ? "is_read = true"
      : b.action === "unread" ? "is_read = false"
      : b.action === "save" ? "saved = true" : "saved = false";
    const { rowCount } = await pool.query(
      `UPDATE notifications SET ${set} WHERE user_id=$1 AND id = ANY($2::uuid[])`,
      [user.id, b.ids],
    );
    return { ok: true, updated: rowCount };
  });

  app.post("/api/v1/notifications/unsubscribe", async (req) => {
    const user = await requireAuth(req);
    const b = (req.body || {}) as { repo?: string };
    if (!b.repo) throw badRequest("repo is required (owner/name)");
    const [o, r] = b.repo.split("/");
    if (!o || !r) throw badRequest("repo must be owner/name");
    const repo = await resolveRepo(o, r);
    await pool.query(
      `INSERT INTO notification_subscriptions (user_id, repo_id, reason, unsubscribed)
       VALUES ($1,$2,'unsubscribed',true)
       ON CONFLICT (user_id, repo_id) DO UPDATE SET unsubscribed=true`,
      [user.id, repo.id],
    );
    return { ok: true };
  });

  app.get("/api/v1/notifications/subscriptions", async (req) => {
    const user = await requireAuth(req);
    const { rows } = await pool.query(
      `SELECT s.*, COALESCE(u.username, o.slug) AS owner_name, r.name AS repo_name
         FROM notification_subscriptions s JOIN repos r ON r.id=s.repo_id
         LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
        WHERE s.user_id=$1 ORDER BY s.created_at DESC`, [user.id],
    );
    return { subscriptions: rows };
  });

  // ---------------- search ----------------
  app.get("/api/v1/search", async (req) => {
    const user = await (async () => { try { return await requireAuth(req); } catch { return null; } })();
    const q = req.query as { q?: string; type?: string; repo?: string; limit?: string };
    const raw = (q.q || "").trim();
    const type = q.type || "repos";
    const qual = parseQualifiers(raw);
    if (q.repo) qual.repo = q.repo;
    const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 50);

    if (type === "repos") {
      // Org members / team members must find their org's private repos:
      // the visibility clause covers org membership and team membership
      // in addition to owner/collaborator (same shape as the repo list
      // in routes/repos.ts). $1 is null for anonymous searchers, so the
      // EXISTS clauses are false for them.
      const where = ["(r.visibility='public' OR r.owner_id = $1 OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=r.org_id AND om.user_id=$1) OR EXISTS (SELECT 1 FROM team_repos tr JOIN team_members tm ON tm.team_id=tr.team_id WHERE tr.repo_id=r.id AND tm.user_id=$1 AND EXISTS (SELECT 1 FROM org_members om2 WHERE om2.org_id=r.org_id AND om2.user_id=$1)))"];
      const args: unknown[] = [user ? user.id : null];
      if (qual.text) { where.push(`(r.name ILIKE $${args.length + 1} OR r.description ILIKE $${args.length + 1})`); args.push(`%${qual.text}%`); }
      if (qual.org) { where.push(`r.org_id = (SELECT id FROM orgs WHERE lower(slug)=lower($${args.length + 1}))`); args.push(qual.org); }
      if (qual.user) { where.push(`r.owner_id = (SELECT id FROM users WHERE lower(username)=lower($${args.length + 1}))`); args.push(qual.user); }
      if (qual.starsGt !== undefined || qual.starsLt !== undefined) {
        const hasStars = await pool.query("SELECT 1 FROM information_schema.tables WHERE table_name='stars'");
        if (hasStars.rows.length) {
          if (qual.starsGt !== undefined) { where.push(`(SELECT count(*) FROM stars s WHERE s.repo_id=r.id) > $${args.length + 1}`); args.push(qual.starsGt); }
          if (qual.starsLt !== undefined) { where.push(`(SELECT count(*) FROM stars s WHERE s.repo_id=r.id) < $${args.length + 1}`); args.push(qual.starsLt); }
        }
      }
      const hasStars = await pool.query("SELECT 1 FROM information_schema.tables WHERE table_name='stars'");
      const starsExpr = hasStars.rows.length
        ? "(SELECT count(*)::int FROM stars s WHERE s.repo_id=r.id) AS stars"
        : "0 AS stars";
      const { rows } = await pool.query(
        `SELECT r.id, r.name, r.description, r.visibility, r.default_branch, r.created_at,
                COALESCE(u.username, o.slug) AS owner, ${starsExpr}
           FROM repos r LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE ${where.join(" AND ")} ORDER BY r.updated_at DESC LIMIT $${args.length + 1}`,
        [...args, limit],
      );
      return { type: "repos", results: rows };
    }

    if (type === "issues" || type === "prs") {
      const table = type === "issues" ? "issues" : "prs";
      const where = [`r.visibility='public'`];
      const args: unknown[] = [];
      if (user) {
        // NOTE: compute both placeholders BEFORE pushing (args.length
        // changes after the first push; using it twice inline produced
        // $1 twice and left $2 unreferenced -> pg "could not determine
        // data type of parameter $2").
        const p1 = args.length + 1;
        const p2 = args.length + 2;
        const p3 = args.length + 3;
        const p4 = args.length + 4;
        // Org members / team members must find issues/PRs in their org's
        // private repos (same visibility shape as repo search above).
        where[0] = `(r.visibility='public' OR r.owner_id = $${p1} OR EXISTS (SELECT 1 FROM collaborators c WHERE c.repo_id=r.id AND c.user_id=$${p2}) OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=r.org_id AND om.user_id=$${p3}) OR EXISTS (SELECT 1 FROM team_repos tr JOIN team_members tm ON tm.team_id=tr.team_id WHERE tr.repo_id=r.id AND tm.user_id=$${p4} AND EXISTS (SELECT 1 FROM org_members om2 WHERE om2.org_id=r.org_id AND om2.user_id=$${p4})))`;
        args.push(user.id, user.id, user.id, user.id);
      }
      if (qual.repo) {
        const [o, r] = qual.repo.split("/");
        if (o && r) { where.push(`r.name = $${args.length + 1} AND COALESCE(u.username, og.slug) = $${args.length + 2}`); args.push(r, o); }
      }
      if (qual.org) { where.push(`og.slug = $${args.length + 1}`); args.push(qual.org); }
      if (qual.user || qual.author) { where.push(`t.author_id = (SELECT id FROM users WHERE lower(username)=lower($${args.length + 1}))`); args.push(qual.user || qual.author); }
      if (qual.state) { where.push(`t.state = $${args.length + 1}`); args.push(qual.state); }
      if (qual.label && type === "issues") { where.push(`EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id=il.label_id WHERE il.issue_id=t.id AND l.name=$${args.length + 1})`); args.push(qual.label); }
      if (qual.text) { where.push(`(t.title ILIKE $${args.length + 1} OR t.body ILIKE $${args.length + 1})`); args.push(`%${qual.text}%`); }
      const { rows } = await pool.query(
        `SELECT t.id, t.number, t.title, t.body, t.state, t.created_at,
                COALESCE(u.username, og.slug) AS owner, r.name AS repo
           FROM ${table} t JOIN repos r ON r.id=t.repo_id
           LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs og ON og.id=r.org_id
          WHERE ${where.join(" AND ")} ORDER BY t.created_at DESC LIMIT $${args.length + 1}`,
        [...args, limit],
      );
      return { type, results: rows };
    }

    if (type === "users") {
      // RENDAH-4 (ronde 4): email TIDAK lagi dipilih dari DB — respons
      // sudah memangkasnya, tapi SQL-nya masih memilih email (defense
      // in depth). Pencarian pun hanya lewat username, bukan email.
      const { rows } = await pool.query(
        "SELECT id, username FROM users WHERE username ILIKE $1 ORDER BY username LIMIT $2",
        [`%${qual.text || qual.user || ""}%`, limit],
      );
      return { type: "users", results: rows.map((r) => ({ id: r.id, username: r.username })) };
    }

    if (type === "code") {
      const term = qual.text;
      if (!term) throw badRequest("code search requires a search term");
      const exts = qual.language ? LANG_EXT[qual.language.toLowerCase()] : undefined;
      // Scoped (repo:owner/name) — perilaku lama, dipertahankan.
      if (qual.repo) {
        const [o, r] = qual.repo.split("/");
        if (!o || !r) throw badRequest("repo qualifier must be owner/name");
        const repo = await resolveRepo(o, r);
        const role = await roleFor(user ? user.id : null, repo);
        if (repo.visibility !== "public" && !role) throw notFound("repository not found");
        const results = await searchCodeInRepo(repo, term, exts, limit);
        return { type: "code", repo: `${repo.owner_name}/${repo.name}`, scoped: true, results };
      }
      // Global — ala github.com: pindai semua repo yang bisa dilihat
      // pemanggil (publik + milik sendiri + org/team), terbaru dulu,
      // maks MAX_GLOBAL_CODE_REPOS repo per kueri. Repo privat yang
      // tidak berhak tidak pernah masuk daftar (klausa visibilitas
      // yang sama dengan pencarian repo di atas).
      const where = ["(r.visibility='public' OR r.owner_id = $1 OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=r.org_id AND om.user_id=$1) OR EXISTS (SELECT 1 FROM team_repos tr JOIN team_members tm ON tm.team_id=tr.team_id WHERE tr.repo_id=r.id AND tm.user_id=$1 AND EXISTS (SELECT 1 FROM org_members om2 WHERE om2.org_id=r.org_id AND om2.user_id=$1)))"];
      const args: unknown[] = [user ? user.id : null];
      if (qual.org) { where.push(`r.org_id = (SELECT id FROM orgs WHERE lower(slug)=lower($${args.length + 1}))`); args.push(qual.org); }
      if (qual.user) { where.push(`r.owner_id = (SELECT id FROM users WHERE lower(username)=lower($${args.length + 1}))`); args.push(qual.user); }
      const { rows } = await pool.query(
        `SELECT r.id, r.name, r.default_branch, r.org_id, COALESCE(u.username, o.slug) AS owner_name
           FROM repos r LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE ${where.join(" AND ")} ORDER BY r.updated_at DESC LIMIT $${args.length + 1}`,
        [...args, MAX_GLOBAL_CODE_REPOS],
      );
      const results: CodeSearchHit[] = [];
      for (const repo of rows) {
        if (results.length >= limit) break;
        const hits = await searchCodeInRepo(repo, term, exts, Math.min(MAX_CODE_HITS_PER_REPO, limit - results.length));
        results.push(...hits);
      }
      return { type: "code", scoped: false, repos_searched: rows.length, results };
    }

    throw badRequest("type must be repos, issues, prs, code or users");
  });
}
