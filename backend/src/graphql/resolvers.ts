/**
 * SB Git — GraphQL resolvers (Tim SB Git Lanjutan, ronde 6, P2-C).
 *
 * Semua akses data memakai ulang helper collab-shared (pool, auth,
 * roleFor, git) sehingga aturan akses + visibilitas repo privat
 * IDENTIK dengan REST. Tidak ada jalur baca/tulis baru di luar itu.
 */
import { GraphQLError } from "graphql";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  pool,
  git,
  gitOk,
  showFile,
  listTreeFiles,
  repoBarePath,
  refSha,
  refExists,
  resolveRepo,
  roleFor,
  ROLE_RANK,
  optionalAuth,
  nextNumber,
  subscribe,
  notify,
  notifyRepoWatchers,
  notifyMentions,
  logActivity,
  dispatchWebhooks,
  authorEmailForUser,
  type AuthUser,
  type RepoRow,
} from "../collab-shared";
import { createBareRepo, deleteBareRepo, initialCommit } from "../git";
import { isValidRepoName } from "../util";
import {
  REACTION_CONTENTS,
  isValidReactionContent,
  isValidReactionSubjectType,
  subjectBelongsToRepo,
  type ReactionSubjectType as RestReactionSubjectType,
} from "../routes/reactions";
import { mergeBlockers } from "../routes/prs";
import { closeIssuesFromMessage } from "../routes/issues";
import { triggerPullRequestRuns, triggerPushRuns, type TriggerRepo } from "../actions-trigger";
import type { FastifyRequest } from "fastify";

export interface GqlContext {
  viewer: AuthUser | null;
}

export async function gqlContext(req: FastifyRequest): Promise<GqlContext> {
  return { viewer: await optionalAuth(req) };
}

/* ------------------------------------------------------------------ */
/* Pagination (cursor = offset base64, seperti GitHub `after`)         */
/* ------------------------------------------------------------------ */

export function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64");
}

export function decodeCursor(after?: string | null): number {
  if (!after) return 0;
  const n = Number(Buffer.from(after, "base64").toString("utf8"));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function clampFirst(first?: number | null): number {
  const n = typeof first === "number" ? first : 10;
  return Math.min(Math.max(n, 1), 100);
}

function conn<T>(nodes: T[], total: number, offset: number): { nodes: T[]; totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null } } {
  return {
    nodes,
    totalCount: total,
    pageInfo: {
      hasNextPage: offset + nodes.length < total,
      endCursor: nodes.length ? encodeCursor(offset + nodes.length) : null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Error helpers                                                       */
/* ------------------------------------------------------------------ */

function unauthenticated(): GraphQLError {
  return new GraphQLError("Authentication required");
}

function repoNotFound(owner: string, name: string): GraphQLError {
  // Sama seperti REST: repo privat yang tidak boleh dibaca dijawab
  // "not found" (bukan "forbidden") supaya keberadaannya tidak bocor.
  return new GraphQLError(`Repository not found: ${owner}/${name}`);
}

/**
 * Repo untuk field Query.repository: repo yang tidak ada ATAU privat
 * tanpa hak baca dijawab null (GitHub: keduanya tidak bisa dibedakan).
 */
async function loadRepoVisible(owner: string, name: string, viewer: AuthUser | null): Promise<RepoRow | null> {
  let repo: RepoRow;
  try {
    repo = await resolveRepo(owner, name);
  } catch {
    return null;
  }
  if (repo.visibility !== "public") {
    const role = await roleFor(viewer ? viewer.id : null, repo);
    if (!role) return null;
  }
  return repo;
}

/** Repo untuk mutasi: tidak terlihat -> error "not found" (bukan null). */
async function loadRepoOrThrow(owner: string, name: string, viewer: AuthUser | null): Promise<RepoRow> {
  const repo = await loadRepoVisible(owner, name, viewer);
  if (!repo) throw repoNotFound(owner, name);
  return repo;
}

/**
 * Peran minimal ala REST requireRepoRole (tapi sebagai GraphQLError,
 * dan repo privat tanpa peran apa pun sudah ditolak loadRepoOrThrow
 * sebagai "not found" — sama seperti REST: 404, bukan 403, supaya
 * keberadaan repo privat tidak bocor).
 */
async function requireRole(viewer: AuthUser, repo: RepoRow, minRole: string): Promise<void> {
  const role = await roleFor(viewer.id, repo);
  if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
    throw new GraphQLError(`requires ${minRole} access on ${repo.owner_name}/${repo.name}`);
  }
}

async function loadIssueOrThrow(repo: RepoRow, number: number): Promise<Record<string, unknown>> {
  const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, number]);
  if (!rows.length) throw new GraphQLError(`Issue not found: #${number}`);
  return rows[0];
}

async function loadPrOrThrow(repo: RepoRow, number: number): Promise<Record<string, unknown>> {
  const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, number]);
  if (!rows.length) throw new GraphQLError(`Pull request not found: #${number}`);
  return rows[0];
}

function triggerRepoOf(repo: RepoRow): TriggerRepo {
  return { id: repo.id, owner: repo.owner_name, name: repo.name, isOrg: !!repo.org_id, defaultBranch: repo.default_branch };
}

/** Clone sementara bare repo (cerminan withTempClone di routes/prs.ts). */
async function withTempClone<T>(barePath: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-gql-pr-"));
  try {
    await git(["clone", "--quiet", barePath, dir]);
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Pemetaan enum GraphQL ReactionSubjectType -> string REST reactions.ts. */
const REACTION_SUBJECT_MAP: Record<string, RestReactionSubjectType> = {
  ISSUE: "issue",
  ISSUE_COMMENT: "issue_comment",
  PULL_REQUEST: "pr",
  PR_COMMENT: "pr_comment",
  DISCUSSION: "discussion",
  DISCUSSION_COMMENT: "discussion_comment",
};

/** Ringkasan reaksi ala REST GET /reactions (dipakai add/removeReaction). */
async function reactionSummary(
  subjectType: RestReactionSubjectType,
  subjectId: string,
  viewerId: string,
): Promise<Record<string, unknown>> {
  const { rows } = await pool.query(
    `SELECT content, user_id, count(*)::int AS c FROM reactions
      WHERE subject_type=$1 AND subject_id=$2 GROUP BY content, user_id`,
    [subjectType, subjectId],
  );
  const countsMap = new Map<string, number>();
  const mine: string[] = [];
  let total = 0;
  for (const r of rows) {
    countsMap.set(r.content as string, (countsMap.get(r.content as string) || 0) + (r.c as number));
    total += r.c as number;
    if (r.user_id === viewerId && !mine.includes(r.content as string)) mine.push(r.content as string);
  }
  const gqlSubject = Object.keys(REACTION_SUBJECT_MAP).find((k) => REACTION_SUBJECT_MAP[k] === subjectType) || subjectType;
  return {
    subjectType: gqlSubject,
    subjectId,
    counts: [...countsMap.entries()].map(([content, count]) => ({ content, count })),
    total,
    mine,
  };
}

/** Terapkan label (nama) ke issue — hanya label yang sudah ada di repo. */
async function setIssueLabels(repo: RepoRow, issueId: string, names: string[]): Promise<void> {
  await pool.query("DELETE FROM issue_labels WHERE issue_id=$1", [issueId]);
  for (const name of names) {
    const l = await pool.query("SELECT id FROM labels WHERE repo_id=$1 AND name=$2", [repo.id, name]);
    if (l.rows.length) {
      await pool.query("INSERT INTO issue_labels (issue_id, label_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [issueId, l.rows[0].id]);
    }
  }
}

/* ------------------------------------------------------------------ */
/* User                                                                */
/* ------------------------------------------------------------------ */

type UserRow = {
  id: string;
  username: string;
  bio: string | null;
  location: string | null;
  website: string | null;
  company: string | null;
  created_at: string;
};

async function userById(id: string): Promise<UserRow | null> {
  const { rows } = await pool.query("SELECT id, username, bio, location, website, company, created_at FROM users WHERE id=$1", [id]);
  return rows[0] || null;
}

async function userByLogin(login: string): Promise<UserRow | null> {
  const { rows } = await pool.query(
    "SELECT id, username, bio, location, website, company, created_at FROM users WHERE lower(username)=lower($1)",
    [login],
  );
  return rows[0] || null;
}

/** Klausa visibilitas repo untuk $1 = id viewer (null bila anon). */
const REPO_VISIBLE_WHERE =
  `(r.visibility='public' OR r.owner_id=$1 ` +
  `OR EXISTS (SELECT 1 FROM collaborators c WHERE c.repo_id=r.id AND c.user_id=$1) ` +
  `OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=r.org_id AND om.user_id=$1) ` +
  `OR EXISTS (SELECT 1 FROM team_repos tr JOIN team_members tm ON tm.team_id=tr.team_id ` +
  `  WHERE tr.repo_id=r.id AND tm.user_id=$1 ` +
  `  AND EXISTS (SELECT 1 FROM org_members om2 WHERE om2.org_id=r.org_id AND om2.user_id=$1)))`;

function userObj(row: UserRow): Record<string, unknown> {
  return {
    __typename: "User",
    id: row.id,
    login: row.username,
    bio: row.bio,
    location: row.location,
    website: row.website,
    company: row.company,
    createdAt: row.created_at,
    repositories: async (args: { first?: number; after?: string }, ctx: GqlContext) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const vid = ctx.viewer ? ctx.viewer.id : null;
      const total = await pool.query(
        `SELECT count(*)::int AS c FROM repos r WHERE r.owner_id=$2 AND ${REPO_VISIBLE_WHERE}`,
        [vid, row.id],
      );
      const { rows } = await pool.query(
        `SELECT r.*, COALESCE(u.username, o.slug) AS owner_name FROM repos r
           LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE r.owner_id=$2 AND ${REPO_VISIBLE_WHERE}
          ORDER BY r.updated_at DESC LIMIT $3 OFFSET $4`,
        [vid, row.id, first, offset],
      );
      return conn(rows.map((r: RepoRow) => repoObj(r, ctx.viewer)), total.rows[0].c, offset);
    },
    starredRepositories: async (args: { first?: number; after?: string }, ctx: GqlContext) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const vid = ctx.viewer ? ctx.viewer.id : null;
      const total = await pool.query(
        `SELECT count(*)::int AS c FROM stars s JOIN repos r ON r.id=s.repo_id WHERE s.user_id=$2 AND ${REPO_VISIBLE_WHERE}`,
        [vid, row.id],
      );
      const { rows } = await pool.query(
        `SELECT r.*, COALESCE(u.username, o.slug) AS owner_name FROM stars s
           JOIN repos r ON r.id=s.repo_id
           LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE s.user_id=$2 AND ${REPO_VISIBLE_WHERE}
          ORDER BY s.created_at DESC LIMIT $3 OFFSET $4`,
        [vid, row.id, first, offset],
      );
      return conn(rows.map((r: RepoRow) => repoObj(r, ctx.viewer)), total.rows[0].c, offset);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Git objects (Blob / Tree / Commit)                                  */
/* ------------------------------------------------------------------ */

async function treeEntries(bare: string, ref: string, prefix = ""): Promise<Array<Record<string, unknown>>> {
  try {
    const { stdout } = await git(["ls-tree", ref, "--", prefix || "."], bare);
    const out: Array<Record<string, unknown>> = [];
    for (const line of stdout.split("\n").filter(Boolean)) {
      const m = line.match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/);
      if (!m) continue;
      out.push({ name: m[4].split("/").pop(), path: m[4], type: m[2] === "tree" ? "tree" : "blob", oid: m[3] });
    }
    return out;
  } catch {
    return [];
  }
}

async function commitObj(bare: string, ref: string): Promise<Record<string, unknown> | null> {
  const sha = await refSha(bare, ref);
  if (!sha) {
    // `ref` mungkin nama branch polos — coba refs/heads/<ref>.
    const alt = await refSha(bare, `refs/heads/${ref}`);
    if (!alt) return null;
    return commitObj(bare, `refs/heads/${ref}`);
  }
  try {
    const { stdout } = await git(["log", "-1", "--format=%H%x00%an%x00%ae%x00%at%x00%B", sha], bare);
    const [oid, an, ae, at, ...msgParts] = stdout.split("\x00");
    const message = (msgParts.join("\x00") || "").trim();
    return {
      __typename: "Commit",
      oid: oid || sha,
      message,
      author: {
        name: an || "",
        email: ae || "",
        date: at ? new Date(Number(at) * 1000).toISOString() : null,
      },
      tree: { entries: await treeEntries(bare, sha) },
    };
  } catch {
    return { __typename: "Commit", oid: sha, message: "", author: null, tree: { entries: [] } };
  }
}

/** GitHub `object(expression: "HEAD:README.md" | "main" | "v1.0.0:path")`. */
async function resolveGitObject(repo: RepoRow, expression: string): Promise<Record<string, unknown> | null> {
  const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
  const colon = expression.indexOf(":");
  let ref = repo.default_branch;
  let filePath: string | null = null;
  if (colon >= 0) {
    ref = expression.slice(0, colon) || repo.default_branch;
    filePath = expression.slice(colon + 1) || null;
  } else if (expression.trim()) {
    ref = expression.trim();
  }
  if (filePath) {
    const text = await showFile(bare, ref, filePath);
    if (text === null) return null;
    return { __typename: "Blob", text, byteSize: Buffer.byteLength(text, "utf8") };
  }
  // Tanpa path: commit pada ref itu (atau tree bila ref menunjuk tree —
  // di SB Git ref selalu commit, jadi kembalikan Commit).
  return commitObj(bare, ref);
}

/* ------------------------------------------------------------------ */
/* Issue / PR / Release                                                */
/* ------------------------------------------------------------------ */

type RepoRef = { owner_name: string; name: string; id: string };

function issueUrl(repo: RepoRef, number: number): string {
  return `/api/v1/repos/${repo.owner_name}/${repo.name}/issues/${number}`;
}

function prUrl(repo: RepoRef, number: number): string {
  return `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${number}`;
}

async function issueLabels(issueId: string, first: number): Promise<Record<string, unknown>> {
  const total = await pool.query("SELECT count(*)::int AS c FROM issue_labels WHERE issue_id=$1", [issueId]);
  const { rows } = await pool.query(
    `SELECT l.id, l.name, l.color, l.description FROM labels l
        JOIN issue_labels il ON il.label_id = l.id WHERE il.issue_id = $1 ORDER BY l.name LIMIT $2`,
    [issueId, first],
  );
  return conn(rows.map((l: Record<string, unknown>) => ({ id: l.id, name: l.name, color: l.color, description: l.description })), total.rows[0].c, 0);
}

function commentObj(repo: RepoRef, row: Record<string, unknown>, authorLogin: string | null): Record<string, unknown> {
  void repo;
  return {
    __typename: "IssueComment",
    id: row.id,
    body: row.body,
    author: authorLogin ? { __typename: "User", id: row.author_id, login: authorLogin } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
  };
}

async function issueComments(issueId: string, first: number, offset: number): Promise<Record<string, unknown>> {
  const total = await pool.query("SELECT count(*)::int AS c FROM issue_comments WHERE issue_id=$1", [issueId]);
  const { rows } = await pool.query(
    `SELECT c.*, u.username AS author FROM issue_comments c JOIN users u ON u.id=c.author_id
      WHERE c.issue_id=$1 ORDER BY c.created_at LIMIT $2 OFFSET $3`,
    [issueId, first, offset],
  );
  return conn(rows.map((r: Record<string, unknown>) => commentObj({ owner_name: "", name: "", id: "" }, r, r.author as string | null)), total.rows[0].c, offset);
}

function issueObj(repo: RepoRef, row: Record<string, unknown>): Record<string, unknown> {
  return {
    __typename: "Issue",
    id: row.id,
    number: row.number,
    title: row.title,
    body: row.body,
    state: (row.state as string) === "open" ? "OPEN" : "CLOSED",
    author: row.author_id
      ? (async () => { const u = await userById(row.author_id as string); return u ? userObj(u) : null; })()
      : null,
    assignee: row.assignee_id
      ? (async () => { const u = await userById(row.assignee_id as string); return u ? userObj(u) : null; })()
      : null,
    labels: async (args: { first?: number }) => issueLabels(row.id as string, clampFirst(args.first)),
    comments: async (args: { first?: number; after?: string }) =>
      issueComments(row.id as string, clampFirst(args.first), decodeCursor(args.after)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
    url: issueUrl(repo, row.number as number),
  };
}

function prObj(repo: RepoRef, row: Record<string, unknown>): Record<string, unknown> {
  const state = (row.state as string) === "merged" ? "MERGED" : (row.state as string) === "open" ? "OPEN" : "CLOSED";
  return {
    __typename: "PullRequest",
    id: row.id,
    number: row.number,
    title: row.title,
    body: row.body,
    state,
    draft: !!row.draft,
    baseRefName: row.base_branch,
    headRefName: row.head_branch,
    author: row.author_id
      ? (async () => { const u = await userById(row.author_id as string); return u ? userObj(u) : null; })()
      : null,
    merged: (row.state as string) === "merged",
    mergedAt: row.merged_at,
    reviews: async (args: { first?: number }) => {
      const first = clampFirst(args.first);
      const total = await pool.query("SELECT count(*)::int AS c FROM pr_reviews WHERE pr_id=$1", [row.id]);
      const { rows } = await pool.query(
        `SELECT r.*, u.username AS reviewer FROM pr_reviews r JOIN users u ON u.id=r.reviewer_id
          WHERE r.pr_id=$1 ORDER BY r.created_at LIMIT $2`,
        [row.id, first],
      );
      return conn(rows.map((r: Record<string, unknown>) => ({
        id: r.id, state: r.state, body: r.body,
        author: { __typename: "User", id: r.reviewer_id, login: r.reviewer },
        createdAt: r.created_at,
      })), total.rows[0].c, 0);
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    url: prUrl(repo, row.number as number),
  };
}

function releaseObj(repo: RepoRef, row: Record<string, unknown>): Record<string, unknown> {
  return {
    __typename: "Release",
    id: row.id,
    tagName: row.tag_name,
    name: row.name,
    body: row.body,
    draft: !!row.draft,
    isPrerelease: !!row.prerelease,
    author: row.author_id
      ? (async () => { const u = await userById(row.author_id as string); return u ? userObj(u) : null; })()
      : null,
    createdAt: row.created_at,
    url: `/api/v1/repos/${repo.owner_name}/${repo.name}/releases/${row.id}`,
  };
}

/* ------------------------------------------------------------------ */
/* Repository                                                          */
/* ------------------------------------------------------------------ */

function repoObj(repo: RepoRow, viewer: AuthUser | null): Record<string, unknown> {
  const ref: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
  return {
    __typename: "Repository",
    id: repo.id,
    name: repo.name,
    nameWithOwner: `${repo.owner_name}/${repo.name}`,
    owner: (async () => {
      // Owner = user personal, atau org (diwakili sebagai User ber-login slug org).
      if (!repo.org_id) {
        if (!repo.owner_id) return null;
        const u = await userById(repo.owner_id);
        return u ? userObj(u) : null;
      }
      const { rows } = await pool.query("SELECT id, slug FROM orgs WHERE id=$1", [repo.org_id]);
      if (!rows.length) return null;
      return { __typename: "User", id: rows[0].id, login: rows[0].slug, bio: null, location: null, website: null, company: null, createdAt: "" };
    })(),
    description: repo.description,
    visibility: repo.visibility === "private" ? "PRIVATE" : "PUBLIC",
    isPrivate: repo.visibility === "private",
    defaultBranchRef: {
      name: repo.default_branch,
      target: async () => {
        const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
        return commitObj(bare, repo.default_branch);
      },
    },
    stargazerCount: (async () => {
      const { rows } = await pool.query("SELECT count(*)::int AS c FROM stars WHERE repo_id=$1", [repo.id]);
      return rows[0].c;
    })(),
    forkCount: (async () => {
      const { rows } = await pool.query("SELECT count(*)::int AS c FROM repos WHERE forked_from=$1", [repo.id]);
      return rows[0].c;
    })(),
    watcherCount: (async () => {
      const { rows } = await pool.query("SELECT count(*)::int AS c FROM watches WHERE repo_id=$1", [repo.id]);
      return rows[0].c;
    })(),
    viewerHasStarred: (async () => {
      if (!viewer) return false;
      const { rows } = await pool.query("SELECT 1 FROM stars WHERE user_id=$1 AND repo_id=$2", [viewer.id, repo.id]);
      return rows.length > 0;
    })(),
    createdAt: repo.created_at,
    updatedAt: repo.updated_at,
    stargazers: async (args: { first?: number; after?: string }) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const total = await pool.query("SELECT count(*)::int AS c FROM stars WHERE repo_id=$1", [repo.id]);
      const { rows } = await pool.query(
        `SELECT u.id, u.username, u.bio, u.location, u.website, u.company, u.created_at
           FROM stars s JOIN users u ON u.id=s.user_id WHERE s.repo_id=$1
          ORDER BY s.created_at DESC LIMIT $2 OFFSET $3`,
        [repo.id, first, offset],
      );
      return conn(rows.map((r: UserRow) => userObj(r)), total.rows[0].c, offset);
    },
    issues: async (args: { first?: number; after?: string; states?: string[] }) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const where = ["repo_id=$1"];
      const params: unknown[] = [repo.id];
      if (args.states && args.states.length) {
        const mapped = args.states.map((s) => (s === "OPEN" ? "open" : "closed"));
        where.push(`state = ANY($${params.length + 1})`);
        params.push(mapped);
      }
      const total = await pool.query(`SELECT count(*)::int AS c FROM issues WHERE ${where.join(" AND ")}`, params);
      const { rows } = await pool.query(
        `SELECT * FROM issues WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, first, offset],
      );
      return conn(rows.map((r: Record<string, unknown>) => issueObj(ref, r)), total.rows[0].c, offset);
    },
    issue: async (args: { number: number }) => {
      const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, args.number]);
      return rows.length ? issueObj(ref, rows[0]) : null;
    },
    pullRequests: async (args: { first?: number; after?: string; states?: string[] }) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const where = ["repo_id=$1"];
      const params: unknown[] = [repo.id];
      if (args.states && args.states.length) {
        const mapped = args.states.map((s) => (s === "OPEN" ? "open" : s === "MERGED" ? "merged" : "closed"));
        where.push(`state = ANY($${params.length + 1})`);
        params.push(mapped);
      }
      const total = await pool.query(`SELECT count(*)::int AS c FROM prs WHERE ${where.join(" AND ")}`, params);
      const { rows } = await pool.query(
        `SELECT * FROM prs WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, first, offset],
      );
      return conn(rows.map((r: Record<string, unknown>) => prObj(ref, r)), total.rows[0].c, offset);
    },
    pullRequest: async (args: { number: number }) => {
      const { rows } = await pool.query("SELECT * FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, args.number]);
      return rows.length ? prObj(ref, rows[0]) : null;
    },
    releases: async (args: { first?: number; after?: string }) => {
      const first = clampFirst(args.first);
      const offset = decodeCursor(args.after);
      const total = await pool.query("SELECT count(*)::int AS c FROM releases WHERE repo_id=$1", [repo.id]);
      const { rows } = await pool.query(
        "SELECT * FROM releases WHERE repo_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3",
        [repo.id, first, offset],
      );
      return conn(rows.map((r: Record<string, unknown>) => releaseObj(ref, r)), total.rows[0].c, offset);
    },
    readme: (async () => {
      const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
      const files = await listTreeFiles(bare, repo.default_branch).catch(() => [] as string[]);
      const found = files.find((f) => /^readme(\.[a-z0-9]+)?$/i.test(f.split("/").pop() || ""));
      if (!found) return null;
      const text = await showFile(bare, repo.default_branch, found);
      if (text === null) return null;
      return { __typename: "Blob", text, byteSize: Buffer.byteLength(text, "utf8") };
    })(),
    object: async (args: { expression: string }) => resolveGitObject(repo, args.expression),
  };
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

async function searchRepos(query: string, first: number, offset: number, viewer: AuthUser | null): Promise<Record<string, unknown>> {
  const vid = viewer ? viewer.id : null;
  const like = `%${query}%`;
  const total = await pool.query(
    `SELECT count(*)::int AS c FROM repos r WHERE ${REPO_VISIBLE_WHERE} AND (r.name ILIKE $2 OR r.description ILIKE $2)`,
    [vid, like],
  );
  const { rows } = await pool.query(
    `SELECT r.*, COALESCE(u.username, o.slug) AS owner_name FROM repos r
       LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
      WHERE ${REPO_VISIBLE_WHERE} AND (r.name ILIKE $2 OR r.description ILIKE $2)
      ORDER BY r.updated_at DESC LIMIT $3 OFFSET $4`,
    [vid, like, first, offset],
  );
  return conn(rows.map((r: RepoRow) => repoObj(r, viewer)), total.rows[0].c, offset);
}

async function searchIssues(query: string, first: number, offset: number, viewer: AuthUser | null): Promise<Record<string, unknown>> {
  const vid = viewer ? viewer.id : null;
  const like = `%${query}%`;
  const total = await pool.query(
    `SELECT count(*)::int AS c FROM issues t JOIN repos r ON r.id=t.repo_id
      WHERE ${REPO_VISIBLE_WHERE} AND (t.title ILIKE $2 OR t.body ILIKE $2)`,
    [vid, like],
  );
  const { rows } = await pool.query(
    `SELECT t.*, COALESCE(u.username, og.slug) AS owner_name, r.name AS repo_name
       FROM issues t JOIN repos r ON r.id=t.repo_id
       LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs og ON og.id=r.org_id
      WHERE ${REPO_VISIBLE_WHERE} AND (t.title ILIKE $2 OR t.body ILIKE $2)
      ORDER BY t.created_at DESC LIMIT $3 OFFSET $4`,
    [vid, like, first, offset],
  );
  return conn(rows.map((r: Record<string, unknown>) =>
    issueObj({ owner_name: r.owner_name as string, name: r.repo_name as string, id: r.repo_id as string }, r),
  ), total.rows[0].c, offset);
}

async function searchUsers(query: string, first: number, offset: number): Promise<Record<string, unknown>> {
  const like = `%${query}%`;
  const total = await pool.query("SELECT count(*)::int AS c FROM users WHERE username ILIKE $1", [like]);
  const { rows } = await pool.query(
    "SELECT id, username, bio, location, website, company, created_at FROM users WHERE username ILIKE $1 ORDER BY username LIMIT $2 OFFSET $3",
    [like, first, offset],
  );
  return conn(rows.map((r: UserRow) => userObj(r)), total.rows[0].c, offset);
}

/* ------------------------------------------------------------------ */
/* Root                                                                */
/* ------------------------------------------------------------------ */

export const rootValue: Record<string, unknown> = {
  viewer: async (_args: unknown, ctx: GqlContext) => {
    if (!ctx.viewer) return null;
    const u = await userById(ctx.viewer.id);
    return u ? userObj(u) : null;
  },
  user: async (args: { login: string }) => {
    const u = await userByLogin(args.login);
    return u ? userObj(u) : null;
  },
  repository: async (args: { owner: string; name: string }, ctx: GqlContext) => {
    const repo = await loadRepoVisible(args.owner, args.name, ctx.viewer);
    return repo ? repoObj(repo, ctx.viewer) : null;
  },
  search: async (args: { type?: string; query: string; first?: number; after?: string }, ctx: GqlContext) => {
    const first = clampFirst(args.first);
    const offset = decodeCursor(args.after);
    const type = args.type || "REPOSITORY";
    if (type === "ISSUE") return searchIssues(args.query, first, offset, ctx.viewer);
    if (type === "USER") return searchUsers(args.query, first, offset);
    return searchRepos(args.query, first, offset, ctx.viewer);
  },

  /* ---------------- mutations ---------------- */

  createIssue: async (args: { input: { owner: string; repository: string; title: string; body?: string; labels?: string[] } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    if (!input.title || !input.title.trim()) throw new GraphQLError("title is required");
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    // Siapa pun yang login dan bisa membaca repo boleh membuat issue
    // (publik: semua login; privat: perlu role) — sama seperti REST
    // requireRepoInteract.
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const n = await nextNumber("issues", repo.id);
    const { rows } = await pool.query(
      `INSERT INTO issues (repo_id, number, title, body, author_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [repo.id, n, input.title.trim(), input.body || "", ctx.viewer.id],
    );
    const issue = rows[0];
    if (Array.isArray(input.labels)) {
      for (const name of input.labels) {
        const l = await pool.query("SELECT id FROM labels WHERE repo_id=$1 AND name=$2", [repo.id, name]);
        if (l.rows.length) {
          await pool.query("INSERT INTO issue_labels (issue_id, label_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [issue.id, l.rows[0].id]);
        }
      }
    }
    await subscribe(ctx.viewer.id, repo.id, "author");
    await notifyMentions(input.body || "", repo, ctx.viewer.id, issueUrl(repoRef, n), "issue", n, `Mentioned in #${n}: ${issue.title}`);
    await notifyRepoWatchers(repo, ctx.viewer.id, {
      type: "issue", reason: "new_issue",
      title: `New issue #${n}: ${issue.title}`,
      url: issueUrl(repoRef, n), refType: "issue", refNumber: n,
    });
    await logActivity(repo.id, ctx.viewer.id, "issue_opened", `Issue #${n}: ${issue.title}`, { number: n });
    await dispatchWebhooks(repo.id, "issues", {
      action: "opened",
      issue: { id: issue.id, number: n, title: issue.title, body: issue.body, state: "open" },
      repository: `${repo.owner_name}/${repo.name}`,
    });
    return { issue: issueObj(repoRef, issue) };
  },

  addIssueComment: async (args: { input: { owner: string; repository: string; number: number; body: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    if (!input.body || !input.body.trim()) throw new GraphQLError("body is required");
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, input.number]);
    if (!rows.length) throw new GraphQLError(`Issue not found: #${input.number}`);
    const issue = rows[0];
    const { rows: c } = await pool.query(
      "INSERT INTO issue_comments (issue_id, author_id, body) VALUES ($1,$2,$3) RETURNING *",
      [issue.id, ctx.viewer.id, input.body],
    );
    await subscribe(ctx.viewer.id, repo.id, "comment");
    await notifyMentions(input.body, repo, ctx.viewer.id, issueUrl(repoRef, issue.number), "issue", issue.number, `Mentioned in #${issue.number}: ${issue.title}`);
    return { comment: commentObj(repoRef, c[0], ctx.viewer.username) };
  },

  closeIssue: async (args: { input: { owner: string; repository: string; number: number } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    const role = await roleFor(ctx.viewer.id, repo);
    if (!role || ROLE_RANK[role] < ROLE_RANK["Triage"]) {
      throw new GraphQLError(`requires Triage access on ${input.owner}/${input.repository}`);
    }
    const { rows } = await pool.query("SELECT * FROM issues WHERE repo_id=$1 AND number=$2", [repo.id, input.number]);
    if (!rows.length) throw new GraphQLError(`Issue not found: #${input.number}`);
    const { rows: upd } = await pool.query(
      "UPDATE issues SET state='closed', close_reason='completed', closed_at=now(), updated_at=now() WHERE id=$1 RETURNING *",
      [rows[0].id],
    );
    await logActivity(repo.id, ctx.viewer.id, "issue_closed", `Issue #${upd[0].number} closed`, { number: upd[0].number });
    return { issue: issueObj(repo, upd[0]) };
  },

  addStar: async (args: { input: { owner: string; repository: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const repo = await loadRepoOrThrow(args.input.owner, args.input.repository, ctx.viewer);
    await pool.query("INSERT INTO stars (user_id, repo_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [ctx.viewer.id, repo.id]);
    return { repository: repoObj(repo, ctx.viewer), starred: true };
  },

  removeStar: async (args: { input: { owner: string; repository: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const repo = await loadRepoOrThrow(args.input.owner, args.input.repository, ctx.viewer);
    await pool.query("DELETE FROM stars WHERE user_id=$1 AND repo_id=$2", [ctx.viewer.id, repo.id]);
    return { repository: repoObj(repo, ctx.viewer), starred: false };
  },

  /* ---- N-13: mutasi tambahan (paritas GitHub) ---- */

  createPullRequest: async (args: { input: { owner: string; repository: string; base: string; head: string; title: string; body?: string; draft?: boolean } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    if (!input.title || !input.title.trim()) throw new GraphQLError("title is required");
    if (!input.base || !input.head) throw new GraphQLError("base and head are required");
    if (input.base === input.head) throw new GraphQLError("base and head must differ");
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    if (!(await refExists(bare, `refs/heads/${input.base}`))) throw new GraphQLError(`base branch not found: ${input.base}`);
    if (!(await refExists(bare, `refs/heads/${input.head}`))) throw new GraphQLError(`head branch not found: ${input.head}`);
    const headSha = await refSha(bare, `refs/heads/${input.head}`);
    const baseSha = await refSha(bare, `refs/heads/${input.base}`);
    const n = await nextNumber("prs", repo.id);
    const { rows } = await pool.query(
      `INSERT INTO prs (repo_id, number, title, body, draft, base_branch, head_branch, head_sha, base_sha, author_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [repo.id, n, input.title.trim(), input.body || "", !!input.draft, input.base, input.head, headSha, baseSha, ctx.viewer.id],
    );
    const pr = rows[0];
    await subscribe(ctx.viewer.id, repo.id, "author");
    await notifyMentions(input.body || "", repo, ctx.viewer.id, prUrl(repoRef, n), "pr", n, `Mentioned in PR #${n}: ${pr.title}`);
    await notifyRepoWatchers(repo, ctx.viewer.id, {
      type: "pr", reason: "new_pr",
      title: `New pull request #${n}: ${pr.title}`,
      url: prUrl(repoRef, n), refType: "pr", refNumber: n,
    });
    await logActivity(repo.id, ctx.viewer.id, "pr_opened", `PR #${n}: ${pr.title}`, { number: n });
    await dispatchWebhooks(repo.id, "pull_request", {
      action: "opened",
      pull_request: { id: pr.id, number: n, title: pr.title, body: pr.body, state: "open" },
      repository: `${repo.owner_name}/${repo.name}`,
    });
    await triggerPullRequestRuns({ repo: triggerRepoOf(repo), number: n, baseBranch: input.base, headBranch: input.head, headSha: headSha || "", action: "opened", actorId: ctx.viewer.id }).catch(() => undefined);
    return { pullRequest: prObj(repoRef, pr) };
  },

  mergePullRequest: async (args: { input: { owner: string; repository: string; number: number; method?: string; message?: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const method = (input.method || "MERGE").toLowerCase();
    if (!["merge", "squash", "rebase"].includes(method)) throw new GraphQLError("method must be MERGE, SQUASH or REBASE");
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Write");
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const pr = await loadPrOrThrow(repo, input.number);
    if (pr.state !== "open") throw new GraphQLError(`pull request is ${pr.state}, not open`);
    if (pr.draft) throw new GraphQLError("draft pull requests cannot be merged");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const headSha = await refSha(bare, `refs/heads/${pr.head_branch as string}`);
    const blockers = await mergeBlockers(repo, pr as unknown as Parameters<typeof mergeBlockers>[1], headSha);
    if (blockers.length) throw new GraphQLError(`merge blocked: ${blockers.join("; ")}`);
    const authorEmail = await authorEmailForUser(ctx.viewer);
    const baseShaBefore = await refSha(bare, `refs/heads/${pr.base_branch as string}`);
    let mergedSha: string;
    let mergedMessages = "";
    try {
      mergedSha = await withTempClone(bare, async (dir) => {
        const g = (a: string[], inp?: string) => git(a, dir, inp ? { input: inp } : {});
        await g(["config", "user.name", ctx.viewer!.username]);
        await g(["config", "user.email", authorEmail]);
        await g(["checkout", pr.base_branch as string]);
        await g(["pull", "--quiet", "origin", pr.base_branch as string]).catch(() => undefined);
        if (method === "merge") {
          await g(["merge", "--no-ff", "-m", input.message || `Merge pull request #${pr.number} from ${pr.head_branch}`, `origin/${pr.head_branch}`]);
        } else if (method === "squash") {
          await g(["merge", "--squash", `origin/${pr.head_branch}`]);
          await g(["commit", "-m", input.message || `${pr.title} (#${pr.number})`]);
        } else {
          await g(["checkout", pr.head_branch as string]);
          await g(["rebase", pr.base_branch as string]);
          await g(["checkout", pr.base_branch as string]);
          await g(["merge", "--ff-only", pr.head_branch as string]);
        }
        const { stdout: logOut } = await g(["log", "--format=%B%x1e", `origin/${pr.base_branch}..HEAD`]);
        mergedMessages = logOut;
        await g(["push", "--quiet", "origin", `${pr.base_branch}:${pr.base_branch}`]);
        const { stdout } = await g(["rev-parse", "HEAD"]);
        return stdout.trim();
      });
    } catch (err) {
      throw new GraphQLError(`merge failed: ${(err as Error).message}`);
    }
    const { rows: upd } = await pool.query(
      "UPDATE prs SET state='merged', merged_at=now(), merged_by=$2, head_sha=$3, updated_at=now() WHERE id=$1 RETURNING *",
      [pr.id, ctx.viewer.id, mergedSha],
    );
    const closedIssues = await closeIssuesFromMessage(repo, `${pr.body}\n${mergedMessages}`, ctx.viewer.id);
    if (pr.author_id !== ctx.viewer.id) {
      await notify({ userId: pr.author_id as string, repoId: repo.id, type: "pr", reason: "merged", title: `PR #${pr.number} merged: ${pr.title}`, url: prUrl(repoRef, pr.number as number), actorId: ctx.viewer.id, refType: "pr", refNumber: pr.number as number });
    }
    await logActivity(repo.id, ctx.viewer.id, "pr_merged", `PR #${pr.number} merged (${method})`, { number: pr.number, method, sha: mergedSha });
    await dispatchWebhooks(repo.id, "pull_request", { action: "closed", merged: true, pull_request: { id: pr.id, number: pr.number, title: pr.title, state: "merged" }, repository: `${repo.owner_name}/${repo.name}` });
    await triggerPushRuns({ repo: triggerRepoOf(repo), ref: `refs/heads/${pr.base_branch}`, oldSha: baseShaBefore || "0000000000000000000000000000000000000000", newSha: mergedSha, actorId: ctx.viewer.id }).catch(() => undefined);
    return { pullRequest: prObj(repoRef, upd[0]), merged: true, sha: mergedSha, closedIssues };
  },

  closePullRequest: async (args: { input: { owner: string; repository: string; number: number } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Triage");
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const pr = await loadPrOrThrow(repo, input.number);
    if (pr.state !== "open") throw new GraphQLError(`pull request is ${pr.state}, not open`);
    const { rows: upd } = await pool.query(
      "UPDATE prs SET state='closed', closed_at=now(), updated_at=now() WHERE id=$1 RETURNING *",
      [pr.id],
    );
    await logActivity(repo.id, ctx.viewer.id, "pr_closed", `PR #${upd[0].number} closed`, { number: upd[0].number });
    return { pullRequest: prObj(repoRef, upd[0]) };
  },

  createRepository: async (args: { input: { name: string; description?: string; visibility?: string; initReadme?: boolean } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const name = (input.name || "").trim();
    if (!isValidRepoName(name)) throw new GraphQLError("Invalid repo name: 1–100 characters; no / \\ ? # %, no .., no leading or trailing spaces");
    const visibility = input.visibility === "PRIVATE" ? "private" : "public";
    const dup = await pool.query(
      "SELECT 1 FROM repos WHERE owner_id=$1 AND org_id IS NULL AND lower(name)=lower($2)",
      [ctx.viewer.id, name],
    );
    if (dup.rows.length) throw new GraphQLError("A repository with this name already exists");
    const barePath = await createBareRepo(ctx.viewer.username, name);
    try {
      const { rows } = await pool.query(
        `INSERT INTO repos (owner_id, name, description, website, visibility)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [ctx.viewer.id, name, input.description || null, null, visibility],
      );
      const repoRow = { ...rows[0], owner_name: ctx.viewer.username } as RepoRow;
      if (input.initReadme) {
        const email = await authorEmailForUser(ctx.viewer);
        await initialCommit(barePath, [{ path: "README.md", content: `# ${name}\n\n${input.description || ""}\n`, mode: "create" }], ctx.viewer.username, email);
      }
      await logActivity(repoRow.id, ctx.viewer.id, "repo_created", `Repository ${name} created`, { name });
      return { repository: repoObj(repoRow, ctx.viewer) };
    } catch (err) {
      await deleteBareRepo(ctx.viewer.username, name).catch(() => undefined);
      throw err;
    }
  },

  updateIssue: async (args: { input: { owner: string; repository: string; number: number; title?: string; body?: string; state?: string; labels?: string[]; assignee?: string | null; milestoneNumber?: number | null } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Triage");
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const issue = await loadIssueOrThrow(repo, input.number);
    const sets: string[] = ["updated_at=now()"];
    const params: unknown[] = [issue.id];
    const pushSet = (sql: string, val: unknown) => { params.push(val); sets.push(sql.replace("?", `$${params.length}`)); };
    if (input.title !== undefined) pushSet("title=?", input.title);
    if (input.body !== undefined) pushSet("body=?", input.body);
    if (input.state !== undefined) {
      const st = input.state === "OPEN" ? "open" : "closed";
      pushSet("state=?", st);
      if (st === "closed") sets.push("closed_at=now()");
      else sets.push("closed_at=NULL");
    }
    let assigneeId: string | null | undefined;
    if (input.assignee !== undefined) {
      if (input.assignee === null || input.assignee === "") assigneeId = null;
      else {
        const u = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [input.assignee]);
        if (!u.rows.length) throw new GraphQLError(`unknown user: ${input.assignee}`);
        assigneeId = u.rows[0].id;
      }
      pushSet("assignee_id=?", assigneeId);
    }
    if (input.milestoneNumber !== undefined) {
      if (input.milestoneNumber === null) pushSet("milestone_id=?", null);
      else {
        const m = await pool.query("SELECT id FROM milestones WHERE repo_id=$1 AND number=$2", [repo.id, input.milestoneNumber]);
        if (!m.rows.length) throw new GraphQLError(`milestone not found: #${input.milestoneNumber}`);
        pushSet("milestone_id=?", m.rows[0].id);
      }
    }
    const { rows: upd } = await pool.query(
      `UPDATE issues SET ${sets.join(", ")} WHERE id=$1 RETURNING *`,
      params,
    );
    if (Array.isArray(input.labels)) await setIssueLabels(repo, issue.id as string, input.labels);
    if (assigneeId && assigneeId !== issue.assignee_id) {
      await subscribe(assigneeId, repo.id, "assign");
      await notify({ userId: assigneeId, repoId: repo.id, type: "issue", reason: "assign", title: `Assigned: ${upd[0].title} (#${upd[0].number})`, url: issueUrl(repoRef, upd[0].number as number), actorId: ctx.viewer.id, refType: "issue", refNumber: upd[0].number as number });
    }
    if (input.state === "CLOSED" && issue.state !== "closed") {
      await logActivity(repo.id, ctx.viewer.id, "issue_closed", `Issue #${upd[0].number} closed`, { number: upd[0].number });
    }
    return { issue: issueObj(repoRef, upd[0]) };
  },

  addReaction: async (args: { input: { owner: string; repository: string; subjectType: string; subjectId: string; content: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    const subjectType = REACTION_SUBJECT_MAP[input.subjectType];
    if (!subjectType || !isValidReactionSubjectType(subjectType)) throw new GraphQLError("subjectType must be ISSUE, ISSUE_COMMENT, PULL_REQUEST, PR_COMMENT, DISCUSSION or DISCUSSION_COMMENT");
    if (!isValidReactionContent(input.content)) throw new GraphQLError(`content must be one of ${REACTION_CONTENTS.join(", ")}`);
    if (!(await subjectBelongsToRepo(repo, subjectType, input.subjectId))) throw new GraphQLError("subject not found");
    await pool.query(
      "INSERT INTO reactions (repo_id, subject_type, subject_id, user_id, content) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [repo.id, subjectType, input.subjectId, ctx.viewer.id, input.content],
    );
    return { reaction: await reactionSummary(subjectType, input.subjectId, ctx.viewer.id), reacted: true };
  },

  removeReaction: async (args: { input: { owner: string; repository: string; subjectType: string; subjectId: string; content: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    const subjectType = REACTION_SUBJECT_MAP[input.subjectType];
    if (!subjectType || !isValidReactionSubjectType(subjectType)) throw new GraphQLError("subjectType must be ISSUE, ISSUE_COMMENT, PULL_REQUEST, PR_COMMENT, DISCUSSION or DISCUSSION_COMMENT");
    if (!isValidReactionContent(input.content)) throw new GraphQLError(`content must be one of ${REACTION_CONTENTS.join(", ")}`);
    if (!(await subjectBelongsToRepo(repo, subjectType, input.subjectId))) throw new GraphQLError("subject not found");
    await pool.query(
      "DELETE FROM reactions WHERE subject_type=$1 AND subject_id=$2 AND user_id=$3 AND content=$4",
      [subjectType, input.subjectId, ctx.viewer.id, input.content],
    );
    return { reaction: await reactionSummary(subjectType, input.subjectId, ctx.viewer.id), reacted: false };
  },

  createRelease: async (args: { input: { owner: string; repository: string; tagName: string; name?: string; body?: string; draft?: boolean; prerelease?: boolean; targetCommitish?: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    if (!input.tagName) throw new GraphQLError("tagName is required");
    if (!/^[A-Za-z0-9._/-]+$/.test(input.tagName)) throw new GraphQLError("invalid tagName");
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Write");
    const repoRef: RepoRef = { owner_name: repo.owner_name || "", name: repo.name, id: repo.id };
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const target = input.targetCommitish || repo.default_branch;
    const targetRef = target.startsWith("refs/") ? target : `refs/heads/${target}`;
    if (!(await gitOk(["rev-parse", "--verify", "--quiet", targetRef], bare))) {
      throw new GraphQLError(`target not found: ${target}`);
    }
    const tagRef = `refs/tags/${input.tagName}`;
    if (!(await gitOk(["rev-parse", "--verify", "--quiet", tagRef], bare))) {
      await git(["tag", input.tagName, targetRef], bare);
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO releases (repo_id, tag_name, name, body, draft, prerelease, author_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [repo.id, input.tagName, input.name || input.tagName, input.body || "", !!input.draft, !!input.prerelease, ctx.viewer.id],
      );
      await logActivity(repo.id, ctx.viewer.id, "release_created", `Release ${input.tagName} created`, { tag: input.tagName });
      await dispatchWebhooks(repo.id, "release", { action: "published", release: rows[0], repository: `${repo.owner_name}/${repo.name}` });
      return { release: releaseObj(repoRef, rows[0]) };
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new GraphQLError(`release already exists for tag ${input.tagName}`);
      throw err;
    }
  },

  updateRepository: async (args: { input: { owner: string; repository: string; description?: string; visibility?: string; defaultBranch?: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Admin");
    if (input.defaultBranch) {
      const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
      if (!(await refExists(bare, `refs/heads/${input.defaultBranch}`))) {
        throw new GraphQLError(`Branch does not exist: ${input.defaultBranch}`);
      }
      await git(["symbolic-ref", "HEAD", `refs/heads/${input.defaultBranch}`], bare);
    }
    const { rows } = await pool.query(
      `UPDATE repos SET description = COALESCE($2, description),
         visibility = COALESCE($3, visibility),
         default_branch = COALESCE($4, default_branch),
         updated_at = NOW() WHERE id=$1 RETURNING *`,
      [repo.id, input.description ?? null, input.visibility === "PRIVATE" ? "private" : input.visibility === "PUBLIC" ? "public" : null, input.defaultBranch ?? null],
    );
    const updated = { ...rows[0], owner_name: repo.owner_name } as RepoRow;
    await logActivity(repo.id, ctx.viewer.id, "repo_updated", `Repository ${repo.name} updated`, {});
    return { repository: repoObj(updated, ctx.viewer) };
  },

  deleteBranch: async (args: { input: { owner: string; repository: string; name: string } }, ctx: GqlContext) => {
    if (!ctx.viewer) throw unauthenticated();
    const input = args.input;
    const repo = await loadRepoOrThrow(input.owner, input.repository, ctx.viewer);
    await requireRole(ctx.viewer, repo, "Write");
    if (input.name === repo.default_branch) throw new GraphQLError("Cannot delete the default branch");
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const exists = await gitOk(["show-ref", "--verify", "--quiet", `refs/heads/${input.name}`], bare);
    if (!exists) throw new GraphQLError(`Branch not found: ${input.name}`);
    await git(["update-ref", "-d", `refs/heads/${input.name}`], bare);
    await logActivity(repo.id, ctx.viewer.id, "branch_deleted", `Branch ${input.name} deleted`, { branch: input.name });
    return { deleted: true };
  },
};
