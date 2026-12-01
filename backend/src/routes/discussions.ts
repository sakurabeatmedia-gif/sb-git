/**
 * SB Git — Discussions (collab agent): categories Announcements / Q&A /
 * Ideas / General, post/comment, upvote, mark-as-answer, convert to issue.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRead, requireRepoRole, requireRepoInteract, nextNumber,
  notify, notifyMentions, subscribe, logActivity,
} from "../collab-shared";

const CATEGORIES = ["Announcements", "Q&A", "Ideas", "General"];

export function registerDiscussionRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/discussions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { category?: string; sort?: string };
    const where = ["d.repo_id = $1"];
    const args: unknown[] = [repo.id];
    if (q.category) {
      if (!CATEGORIES.includes(q.category)) throw badRequest(`category must be one of ${CATEGORIES.join(", ")}`);
      where.push(`d.category = $${args.length + 1}`); args.push(q.category);
    }
    const order = q.sort === "top" ? "(SELECT count(*) FROM discussion_votes v WHERE v.discussion_id=d.id) DESC, d.created_at DESC" : "d.created_at DESC";
    const { rows } = await pool.query(
      `SELECT d.*, u.username AS author,
              (SELECT count(*)::int FROM discussion_votes v WHERE v.discussion_id=d.id) AS upvotes,
              (SELECT count(*)::int FROM discussion_comments c WHERE c.discussion_id=d.id) AS comments
         FROM discussions d JOIN users u ON u.id=d.author_id
        WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT 100`,
      args,
    );
    return { discussions: rows, categories: CATEGORIES };
  });

  app.post("/api/v1/repos/:owner/:repo/discussions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { category?: string; title?: string; body?: string };
    if (!b.category || !CATEGORIES.includes(b.category)) throw badRequest(`category must be one of ${CATEGORIES.join(", ")}`);
    if (!b.title) throw badRequest("title is required");
    if (b.category === "Announcements") {
      const role = await (async () => { const { roleFor } = await import("../collab-shared"); return roleFor(user.id, repo); })();
      if (role !== "Admin" && role !== "Maintain") throw badRequest("only maintainers can post Announcements");
    }
    const n = await nextNumber("discussions", repo.id);
    const { rows } = await pool.query(
      "INSERT INTO discussions (repo_id, number, category, title, body, author_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
      [repo.id, n, b.category, b.title, b.body || "", user.id],
    );
    await subscribe(user.id, repo.id, "author");
    await notifyMentions(b.body || "", repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/discussions/${n}`, "discussion", n, `Mentioned in discussion #${n}`);
    await logActivity(repo.id, user.id, "discussion_created", `Discussion #${n}: ${b.title}`, { number: n });
    return { discussion: { ...rows[0], author: user.username, upvotes: 0, comments: 0 } };
  });

  app.get("/api/v1/repos/:owner/:repo/discussions/:n", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT d.*, u.username AS author,
              (SELECT count(*)::int FROM discussion_votes v WHERE v.discussion_id=d.id) AS upvotes
         FROM discussions d JOIN users u ON u.id=d.author_id
        WHERE d.repo_id=$1 AND d.number=$2`,
      [repo.id, Number(p.n)],
    );
    if (!rows.length) throw notFound("discussion not found");
    const comments = await pool.query(
      `SELECT c.*, u.username AS author FROM discussion_comments c JOIN users u ON u.id=c.author_id
        WHERE c.discussion_id=$1 ORDER BY c.created_at`,
      [rows[0].id],
    );
    return { discussion: rows[0], comments: comments.rows };
  });

  app.post("/api/v1/repos/:owner/:repo/discussions/:n/comments", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { body?: string };
    if (!b.body || !b.body.trim()) throw badRequest("body is required");
    const { rows } = await pool.query("SELECT * FROM discussions WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("discussion not found");
    const d = rows[0];
    const { rows: c } = await pool.query(
      "INSERT INTO discussion_comments (discussion_id, author_id, body) VALUES ($1,$2,$3) RETURNING *",
      [d.id, user.id, b.body],
    );
    await subscribe(user.id, repo.id, "comment");
    if (d.author_id !== user.id) {
      await notify({ userId: d.author_id, repoId: repo.id, type: "discussion", reason: "comment", title: `New comment on discussion #${d.number}: ${d.title}`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/discussions/${d.number}`, actorId: user.id, refType: "discussion", refNumber: d.number });
    }
    await notifyMentions(b.body, repo, user.id, `/api/v1/repos/${repo.owner_name}/${repo.name}/discussions/${d.number}`, "discussion", d.number, `Mentioned in discussion #${d.number}`);
    return { comment: { ...c[0], author: user.username } };
  });

  app.post("/api/v1/repos/:owner/:repo/discussions/:n/upvote", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT id FROM discussions WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("discussion not found");
    await pool.query("INSERT INTO discussion_votes (discussion_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [rows[0].id, user.id]);
    const count = await pool.query("SELECT count(*)::int AS c FROM discussion_votes WHERE discussion_id=$1", [rows[0].id]);
    return { ok: true, upvotes: count.rows[0].c };
  });

  app.delete("/api/v1/repos/:owner/:repo/discussions/:n/upvote", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT id FROM discussions WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("discussion not found");
    await pool.query("DELETE FROM discussion_votes WHERE discussion_id=$1 AND user_id=$2", [rows[0].id, user.id]);
    const count = await pool.query("SELECT count(*)::int AS c FROM discussion_votes WHERE discussion_id=$1", [rows[0].id]);
    return { ok: true, upvotes: count.rows[0].c };
  });

  app.post("/api/v1/repos/:owner/:repo/discussions/:n/answer/:commentId", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string; commentId: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rows } = await pool.query("SELECT * FROM discussions WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("discussion not found");
    const d = rows[0];
    if (d.category !== "Q&A") throw badRequest("only Q&A discussions can have a marked answer");
    if (d.author_id !== user.id) {
      const { roleFor } = await import("../collab-shared");
      const role = await roleFor(user.id, repo);
      if (role !== "Admin" && role !== "Maintain") throw badRequest("only the discussion author or a maintainer can mark an answer");
    }
    const c = await pool.query("SELECT id, author_id FROM discussion_comments WHERE id=$1 AND discussion_id=$2", [p.commentId, d.id]);
    if (!c.rows.length) throw notFound("comment not found");
    await pool.query("UPDATE discussions SET answer_comment_id=$1, updated_at=now() WHERE id=$2", [p.commentId, d.id]);
    if (c.rows[0].author_id !== user.id) {
      await notify({ userId: c.rows[0].author_id, repoId: repo.id, type: "discussion", reason: "answer", title: `Your comment was marked as the answer in discussion #${d.number}`, url: `/api/v1/repos/${repo.owner_name}/${repo.name}/discussions/${d.number}`, actorId: user.id, refType: "discussion", refNumber: d.number });
    }
    return { ok: true, answer_comment_id: p.commentId };
  });

  app.post("/api/v1/repos/:owner/:repo/discussions/:n/convert-to-issue", async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const { rows } = await pool.query("SELECT * FROM discussions WHERE repo_id=$1 AND number=$2", [repo.id, Number(p.n)]);
    if (!rows.length) throw notFound("discussion not found");
    const d = rows[0];
    const num = await nextNumber("issues", repo.id);
    const { rows: iss } = await pool.query(
      `INSERT INTO issues (repo_id, number, title, body, author_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [repo.id, num, d.title, `${d.body}\n\n---\nConverted from discussion #${d.number}.`, d.author_id],
    );
    await logActivity(repo.id, user.id, "discussion_converted", `Discussion #${d.number} converted to issue #${num}`, { discussion: d.number, issue: num });
    return { issue: iss[0], issue_number: num };
  });
}
