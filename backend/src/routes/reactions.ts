/**
 * SB Git — Reactions emoji ala GitHub (Tim SB Git Lanjutan, ronde 6, P1-A / I-1).
 *
 * GitHub: setiap issue / PR / komentar / diskusi bisa diberi salah satu
 * dari 8 reaksi: +1 (👍), -1 (👎), laugh (😄), hooray (🎉), confused (😕),
 * heart (❤️), rocket (🚀), eyes (👀). Satu pengguna = maks. satu reaksi
 * yang sama per subjek; klik kedua menghapusnya (toggle).
 *
 * Endpoint (semua di bawah satu repo — subjek selalu divalidasi milik
 * repo itu, jadi reaksi tidak bisa "dibocorkan" lintas repo):
 *   GET    /api/v1/repos/:owner/:repo/reactions?subject_type=&subject_id=
 *          subject_id boleh daftar dipisah koma — mengembalikan hitungan
 *          per subjek + reaksi si pemanggil ("mine"). Bisa dibaca anonim
 *          untuk repo publik (seperti GitHub: reaksi terlihat publik).
 *   POST   /api/v1/repos/:owner/:repo/reactions  {subject_type, subject_id, content}
 *          Toggle: belum ada → dibuat (reacted: true); sudah ada →
 *          dihapus (reacted: false). Butuh login + bisa berinteraksi
 *          dengan repo (aturan yang sama seperti berkomentar).
 *   DELETE /api/v1/repos/:owner/:repo/reactions  {subject_type, subject_id, content}
 *          Hapus eksplisit (idempotent — tidak ada pun tetap ok).
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound,
  requireAuth, requireRepoInteract, requireRepoRead,
  type RepoRow,
} from "../collab-shared";

/** Emoji reaksi yang diizinkan — sama persis dengan GitHub. */
export const REACTION_CONTENTS = ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"] as const;
export type ReactionContent = (typeof REACTION_CONTENTS)[number];

/** Jenis subjek yang bisa diberi reaksi. */
export const REACTION_SUBJECT_TYPES = ["issue", "issue_comment", "pr", "pr_comment", "discussion", "discussion_comment"] as const;
export type ReactionSubjectType = (typeof REACTION_SUBJECT_TYPES)[number];

/** Label emoji untuk tiap content (dipakai dashboard). */
export const REACTION_EMOJI: Record<ReactionContent, string> = {
  "+1": "👍", "-1": "👎", laugh: "😄", hooray: "🎉",
  confused: "😕", heart: "❤️", rocket: "🚀", eyes: "👀",
};

export function isValidReactionContent(content: unknown): content is ReactionContent {
  return typeof content === "string" && (REACTION_CONTENTS as readonly string[]).includes(content);
}

export function isValidReactionSubjectType(t: unknown): t is ReactionSubjectType {
  return typeof t === "string" && (REACTION_SUBJECT_TYPES as readonly string[]).includes(t);
}

/**
 * Pastikan subjek (issue/komentar/dst.) memang milik repo ini.
 * Mengembalikan true bila ada; false bila tidak ada / milik repo lain.
 * Dipakai murni lewat SQL — satu query per jenis subjek.
 */
export async function subjectBelongsToRepo(
  repo: RepoRow,
  subjectType: ReactionSubjectType,
  subjectId: string,
): Promise<boolean> {
  const q: Record<ReactionSubjectType, string> = {
    issue: "SELECT 1 FROM issues WHERE id=$1 AND repo_id=$2",
    issue_comment:
      "SELECT 1 FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE c.id=$1 AND i.repo_id=$2",
    pr: "SELECT 1 FROM prs WHERE id=$1 AND repo_id=$2",
    pr_comment:
      "SELECT 1 FROM pr_comments c JOIN prs p ON p.id=c.pr_id WHERE c.id=$1 AND p.repo_id=$2",
    discussion: "SELECT 1 FROM discussions WHERE id=$1 AND repo_id=$2",
    discussion_comment:
      "SELECT 1 FROM discussion_comments c JOIN discussions d ON d.id=c.discussion_id WHERE c.id=$1 AND d.repo_id=$2",
  };
  const { rows } = await pool.query(q[subjectType], [subjectId, repo.id]);
  return rows.length > 0;
}

export interface ReactionSummary {
  subject_type: ReactionSubjectType;
  subject_id: string;
  /** Hitungan per content, mis. {"+1": 3, "heart": 1}. Hanya content > 0. */
  counts: Record<string, number>;
  total: number;
  /** Content yang diberi SI PEMANGGIL (kosong bila anon / belum memberi). */
  mine: ReactionContent[];
}

async function summarizeReactions(
  subjectType: ReactionSubjectType,
  subjectIds: string[],
  viewerId: string | null,
): Promise<ReactionSummary[]> {
  if (!subjectIds.length) return [];
  const { rows } = await pool.query(
    `SELECT subject_id, content, user_id, count(*)::int AS c FROM reactions
      WHERE subject_type=$1 AND subject_id = ANY($2::uuid[])
      GROUP BY subject_id, content, user_id`,
    [subjectType, subjectIds],
  );
  const bySubject = new Map<string, ReactionSummary>();
  for (const id of subjectIds) {
    bySubject.set(id, { subject_type: subjectType, subject_id: id, counts: {}, total: 0, mine: [] });
  }
  for (const r of rows) {
    const s = bySubject.get(r.subject_id as string);
    if (!s) continue;
    s.counts[r.content as string] = (s.counts[r.content as string] || 0) + (r.c as number);
    s.total += r.c as number;
    if (viewerId && r.user_id === viewerId) s.mine.push(r.content as ReactionContent);
  }
  return [...bySubject.values()];
}

export function registerReactionRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/reactions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const q = req.query as { subject_type?: string; subject_id?: string };
    if (!isValidReactionSubjectType(q.subject_type)) throw badRequest("subject_type must be issue, issue_comment, pr, pr_comment, discussion or discussion_comment");
    const ids = (q.subject_id || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100);
    if (!ids.length) throw badRequest("subject_id is required");
    // Validasi UUID kasar sebelum ke SQL (hindari error 500 dari pg
    // untuk string yang bukan UUID — jawab 400 yang jujur).
    const uuidRe = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    if (!ids.every((id) => uuidRe.test(id))) throw badRequest("subject_id must be UUID(s)");
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const viewer = await (async () => { try { return await requireAuth(req); } catch { return null; } })();
    // Subjek yang bukan milik repo ini tidak ikut dihitung (tapi jangan
    // bocorkan lewat 404 — cukup kembalikan ringkasan kosong).
    const owned: string[] = [];
    for (const id of ids) {
      if (await subjectBelongsToRepo(repo, q.subject_type, id)) owned.push(id);
    }
    const summaries = await summarizeReactions(q.subject_type, owned, viewer ? viewer.id : null);
    return { reactions: summaries };
  });

  app.post("/api/v1/repos/:owner/:repo/reactions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { subject_type?: unknown; subject_id?: unknown; content?: unknown };
    if (!isValidReactionSubjectType(b.subject_type)) throw badRequest("subject_type must be issue, issue_comment, pr, pr_comment, discussion or discussion_comment");
    if (typeof b.subject_id !== "string" || !b.subject_id) throw badRequest("subject_id is required");
    if (!isValidReactionContent(b.content)) throw badRequest(`content must be one of ${REACTION_CONTENTS.join(", ")}`);
    if (!(await subjectBelongsToRepo(repo, b.subject_type, b.subject_id))) throw notFound("subject not found");
    const { rows } = await pool.query(
      "SELECT id FROM reactions WHERE subject_type=$1 AND subject_id=$2 AND user_id=$3 AND content=$4",
      [b.subject_type, b.subject_id, user.id, b.content],
    );
    let reacted: boolean;
    if (rows.length) {
      await pool.query("DELETE FROM reactions WHERE id=$1", [rows[0].id]);
      reacted = false;
    } else {
      await pool.query(
        "INSERT INTO reactions (repo_id, subject_type, subject_id, user_id, content) VALUES ($1,$2,$3,$4,$5)",
        [repo.id, b.subject_type, b.subject_id, user.id, b.content],
      );
      reacted = true;
    }
    const [summary] = await summarizeReactions(b.subject_type, [b.subject_id], user.id);
    return { reacted, reaction: summary };
  });

  app.delete("/api/v1/repos/:owner/:repo/reactions", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoInteract(req, p.owner, p.repo);
    const b = (req.body || {}) as { subject_type?: unknown; subject_id?: unknown; content?: unknown };
    if (!isValidReactionSubjectType(b.subject_type)) throw badRequest("subject_type must be issue, issue_comment, pr, pr_comment, discussion or discussion_comment");
    if (typeof b.subject_id !== "string" || !b.subject_id) throw badRequest("subject_id is required");
    if (!isValidReactionContent(b.content)) throw badRequest(`content must be one of ${REACTION_CONTENTS.join(", ")}`);
    if (!(await subjectBelongsToRepo(repo, b.subject_type, b.subject_id))) throw notFound("subject not found");
    await pool.query(
      "DELETE FROM reactions WHERE subject_type=$1 AND subject_id=$2 AND user_id=$3 AND content=$4",
      [b.subject_type, b.subject_id, user.id, b.content],
    );
    const [summary] = await summarizeReactions(b.subject_type, [b.subject_id], user.id);
    return { ok: true, reaction: summary };
  });
}
