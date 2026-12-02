/**
 * SB Git — GraphQL resolvers (Tim SB Git Lanjutan, ronde 6, P2-C).
 *
 * Semua akses data memakai ulang helper collab-shared (pool, auth,
 * roleFor, git) sehingga aturan akses + visibilitas repo privat
 * IDENTIK dengan REST. Tidak ada jalur baca/tulis baru di luar itu.
 */
import { GraphQLError } from "graphql";
import {
  pool,
  git,
  showFile,
  listTreeFiles,
  repoBarePath,
  refSha,
  resolveRepo,
  roleFor,
  ROLE_RANK,
  optionalAuth,
  nextNumber,
  subscribe,
  notifyRepoWatchers,
  notifyMentions,
  logActivity,
  dispatchWebhooks,
  type AuthUser,
  type RepoRow,
} from "../collab-shared";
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
};
