/**
 * SB Git — Wiki (collab agent). Wiki lives in a second bare repo
 * `<repo>.wiki.git`, created on first wiki write.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRead, requireRepoRole, git, gitOk,
  repoBarePath, logActivity, authorEmailForUser,
} from "../collab-shared";

/**
 * Wiki bare repo: berdampingan dengan repo induk — repo org di bawah
 * orgs/ (skema item 4, ronde 3), dengan fallback ke path lama untuk
 * wiki org yang sudah ada sebelum pemisahan (repoBarePath resolving).
 */
function wikiBarePath(ownerName: string, repoName: string, isOrg = false): string {
  const base = repoBarePath(ownerName, repoName, isOrg).replace(/\.git$/, "");
  return `${base}.wiki.git`;
}

async function ensureWikiRepo(ownerName: string, repoName: string, isOrg = false): Promise<string> {
  const bare = wikiBarePath(ownerName, repoName, isOrg);
  if (!fs.existsSync(bare)) {
    await fs.promises.mkdir(path.dirname(bare), { recursive: true });
    await git(["init", "--bare", "--initial-branch=main", bare]);
  }
  return bare;
}

function pageFile(page: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,99}$/.test(page)) throw badRequest("invalid page name");
  return `${page.replace(/ /g, "-")}.md`;
}

export function registerWikiRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/wiki", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = wikiBarePath(repo.owner_name, repo.name, !!repo.org_id);
    if (!fs.existsSync(bare)) return { pages: [] };
    const hasHead = await gitOk(["rev-parse", "--verify", "--quiet", "HEAD"], bare);
    if (!hasHead) return { pages: [] };
    const { stdout } = await git(["ls-tree", "-r", "--name-only", "HEAD"], bare);
    return { pages: stdout.split("\n").filter(Boolean).map((f) => f.replace(/\.md$/, "").replace(/-/g, " ")) };
  });

  app.get("/api/v1/repos/:owner/:repo/wiki/:page", async (req) => {
    const p = req.params as { owner: string; repo: string; page: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = wikiBarePath(repo.owner_name, repo.name, !!repo.org_id);
    if (!fs.existsSync(bare)) throw notFound("wiki page not found");
    try {
      const { stdout } = await git(["show", `HEAD:${pageFile(decodeURIComponent(p.page))}`], bare);
      return { page: decodeURIComponent(p.page), content: stdout };
    } catch {
      throw notFound("wiki page not found");
    }
  });

  app.put("/api/v1/repos/:owner/:repo/wiki/:page", async (req) => {
    const p = req.params as { owner: string; repo: string; page: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { content?: string; message?: string };
    if (typeof b.content !== "string") throw badRequest("content is required");
    const bare = await ensureWikiRepo(repo.owner_name, repo.name, !!repo.org_id);
    const page = decodeURIComponent(p.page);
    const file = pageFile(page);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-wiki-"));
    try {
      await git(["clone", "--quiet", bare, dir]);
      await git(["config", "user.name", user.username], dir);
      // RENDAH-3 (ronde 4): commit wiki memakai alamat noreply bila opt-in.
      await git(["config", "user.email", await authorEmailForUser(user)], dir);
      await fs.promises.writeFile(path.join(dir, file), b.content);
      await git(["add", file], dir);
      await git(["commit", "-m", b.message || `Update wiki page ${page}`], dir);
      await git(["push", "--quiet", "origin", "main:main"], dir);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await logActivity(repo.id, user.id, "wiki_edit", `Wiki page ${page} updated`, { page });
    return { ok: true, page };
  });

  app.delete("/api/v1/repos/:owner/:repo/wiki/:page", async (req) => {
    const p = req.params as { owner: string; repo: string; page: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const bare = wikiBarePath(repo.owner_name, repo.name, !!repo.org_id);
    if (!fs.existsSync(bare)) throw notFound("wiki page not found");
    const page = decodeURIComponent(p.page);
    const file = pageFile(page);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sbgit-wiki-"));
    try {
      await git(["clone", "--quiet", bare, dir]);
      if (!fs.existsSync(path.join(dir, file))) throw notFound("wiki page not found");
      await git(["config", "user.name", user.username], dir);
      // RENDAH-3 (ronde 4): commit wiki memakai alamat noreply bila opt-in.
      await git(["config", "user.email", await authorEmailForUser(user)], dir);
      await git(["rm", "--quiet", file], dir);
      await git(["commit", "-m", `Delete wiki page ${page}`], dir);
      await git(["push", "--quiet", "origin", "main:main"], dir);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await logActivity(repo.id, user.id, "wiki_delete", `Wiki page ${page} deleted`, { page });
    return { ok: true };
  });
}
