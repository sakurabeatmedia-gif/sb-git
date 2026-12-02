/**
 * SB Git — Security (collab agent), honest scope:
 * - SECURITY.md rendering from the repo tree.
 * - Private vulnerability reporting: reports are visible only to
 *   repo maintainers (Write+), never public.
 * - Dependency graph from manifests (package.json, requirements.txt,
 *   go.mod, Cargo.toml) + SBOM export (SPDX JSON).
 * - Secret scanning on push belongs to CORE; this module only exposes
 *   GET .../security/overview stating its status honestly.
 * - Code scanning: no scanner is wired in; the overview says so.
 * - The overview's `open_vulnerability_reports` count is Write+-gated:
 *   it counts private reports, so anon / Read viewers do not get the field.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, forbidden, notFound, requireRepoRead, requireRepoRole,
  nextNumber, showFile, listTreeFiles, repoBarePath, git, ROLE_RANK,
} from "../collab-shared";

interface Dep { ecosystem: string; name: string; version: string; direct: boolean }

async function parseManifests(owner: string, repoName: string, ref: string, isOrg = false): Promise<Dep[]> {
  const bare = repoBarePath(owner, repoName, isOrg);
  const deps: Dep[] = [];
  const pkg = await showFile(bare, ref, "package.json");
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      for (const [section, direct] of [["dependencies", true], ["devDependencies", false]] as const) {
        const obj = j[section] as Record<string, string> | undefined;
        if (obj) for (const [name, version] of Object.entries(obj)) deps.push({ ecosystem: "npm", name, version: String(version), direct });
      }
    } catch { /* invalid package.json: no deps parsed */ }
  }
  const req = await showFile(bare, ref, "requirements.txt");
  if (req) {
    for (const line of req.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || t.startsWith("-")) continue;
      const m = t.match(/^([A-Za-z0-9_.-]+)\s*(?:==|>=|~=|<=|>|<)?\s*([0-9A-Za-z.*+-]*)/);
      if (m) deps.push({ ecosystem: "pip", name: m[1], version: m[2] || "", direct: true });
    }
  }
  const gomod = await showFile(bare, ref, "go.mod");
  if (gomod) {
    let inRequire = false;
    for (const line of gomod.split("\n")) {
      const t = line.trim();
      if (t.startsWith("require (")) { inRequire = true; continue; }
      if (inRequire && t === ")") { inRequire = false; continue; }
      const m = t.match(/^([a-z0-9./-]+)\s+v?([0-9][0-9A-Za-z.+-]*)/i);
      if (m && (inRequire || t.startsWith("require "))) deps.push({ ecosystem: "go", name: m[1], version: m[2], direct: true });
    }
  }
  const cargo = await showFile(bare, ref, "Cargo.toml");
  if (cargo) {
    let section = "";
    for (const line of cargo.split("\n")) {
      const t = line.trim();
      const sec = t.match(/^\[([^\]]+)\]$/);
      if (sec) { section = sec[1]; continue; }
      if (section === "dependencies" || section === "dev-dependencies") {
        const m = t.match(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{\s*version\s*=\s*"([^"]+)")/);
        if (m) deps.push({ ecosystem: "cargo", name: m[1], version: m[2] || m[3] || "", direct: section === "dependencies" });
      }
    }
  }
  return deps;
}

export function registerSecurityRoutes(app: FastifyInstance): void {
  const base = "/api/v1/repos/:owner/:repo/security";

  app.get(`${base}/overview`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, role } = await requireRepoRead(req, p.owner, p.repo);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const ref = `refs/heads/${repo.default_branch}`;
    const securityMd = await showFile(bare, ref, "SECURITY.md");
    // open_vulnerability_reports counts PRIVATE reports (the reports
    // themselves are Write-gated), so the number is only included for
    // viewers with Write+ on the repo. Anon / Read viewers get no such
    // field at all — the rest of the overview (SECURITY.md presence,
    // scanning status) is genuinely public.
    const canSeeVulnCount = !!role && ROLE_RANK[role] >= ROLE_RANK["Write"];
    const vuln = canSeeVulnCount
      ? await pool.query("SELECT count(*)::int AS c FROM vulnerability_reports WHERE repo_id=$1 AND state='open'", [repo.id])
      : null;
    const deps = await pool.query("SELECT count(*)::int AS c FROM dependencies WHERE repo_id=$1", [repo.id]);
    return {
      repository: `${repo.owner_name}/${repo.name}`,
      security_policy_present: !!securityMd,
      ...(canSeeVulnCount ? { open_vulnerability_reports: vuln!.rows[0].c } : {}),
      dependencies_tracked: deps.rows[0].c,
      secret_scanning: {
        enabled: true,
        scope: "Local-pattern scanning on push (CORE): regex/entropy scan for common patterns such as AWS keys, private keys and generic tokens. This is local-pattern scanning, NOT GitHub's partner catalogue.",
        status: "implemented by CORE in the push path; this endpoint only reports its status",
      },
      code_scanning: {
        enabled: false,
        note: "No code scanner is wired in yet. The Security page states this honestly; no scan results are faked.",
      },
    };
  });

  app.get(`${base}/policy`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const ref = `refs/heads/${repo.default_branch}`;
    const content = await showFile(bare, ref, "SECURITY.md") || await showFile(bare, ref, ".github/SECURITY.md");
    if (!content) throw notFound("no SECURITY.md in this repository");
    return { policy: content };
  });

  // ---- private vulnerability reports ----
  app.get(`${base}/vulnerabilities`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const q = req.query as { state?: string };
    const where = ["repo_id = $1"];
    const args: unknown[] = [repo.id];
    if (q.state) { where.push(`state = $${args.length + 1}`); args.push(q.state); }
    const { rows } = await pool.query(
      `SELECT v.*, u.username AS reporter FROM vulnerability_reports v JOIN users u ON u.id=v.reporter_id
        WHERE ${where.join(" AND ")} ORDER BY v.created_at DESC`,
      args,
    );
    return { reports: rows };
  });

  app.post(`${base}/vulnerabilities`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Triage");
    const b = (req.body || {}) as { title?: string; body?: string; severity?: string };
    if (!b.title) throw badRequest("title is required");
    if (b.severity && !["low", "medium", "high", "critical"].includes(b.severity)) throw badRequest("invalid severity");
    const n = await nextNumber("vulnerability_reports", repo.id);
    const { rows } = await pool.query(
      `INSERT INTO vulnerability_reports (repo_id, number, title, body, reporter_id, severity)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [repo.id, n, b.title, b.body || "", user.id, b.severity || "medium"],
    );
    return { report: rows[0], note: "This report is private: visible only to repository maintainers (Write access or higher)." };
  });

  app.patch(`${base}/vulnerabilities/:n`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { state?: string; severity?: string };
    if (b.state && !["open", "fixed", "dismissed"].includes(b.state)) throw badRequest("invalid state");
    const { rows } = await pool.query(
      `UPDATE vulnerability_reports SET state=COALESCE($3,state), severity=COALESCE($4,severity), updated_at=now()
       WHERE repo_id=$1 AND number=$2 RETURNING *`,
      [repo.id, Number(p.n), b.state || null, b.severity || null],
    );
    if (!rows.length) throw notFound("vulnerability report not found");
    return { report: rows[0] };
  });

  // ---- dependency graph + SBOM ----
  app.get(`${base}/dependencies`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string; refresh?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    if (q.refresh === "true") {
      const deps = await parseManifests(repo.owner_name, repo.name, ref, !!repo.org_id);
      await pool.query("DELETE FROM dependencies WHERE repo_id=$1 AND ref=$2", [repo.id, ref]);
      for (const d of deps) {
        await pool.query(
          `INSERT INTO dependencies (repo_id, ref, ecosystem, name, version, direct)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (repo_id, ref, ecosystem, name) DO UPDATE SET version=EXCLUDED.version`,
          [repo.id, ref, d.ecosystem, d.name, d.version, d.direct],
        );
      }
    }
    const { rows } = await pool.query(
      "SELECT ecosystem, name, version, direct FROM dependencies WHERE repo_id=$1 AND ref=$2 ORDER BY ecosystem, name",
      [repo.id, ref],
    );
    const manifests = await listTreeFiles(repoBarePath(repo.owner_name, repo.name, !!repo.org_id), ref, "");
    const found = manifests.filter((f) => ["package.json", "requirements.txt", "go.mod", "Cargo.toml"].includes(f.split("/").pop() || ""));
    return { ref, manifests: found, dependencies: rows };
  });

  app.get(`${base}/sbom`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    let { rows } = await pool.query(
      "SELECT ecosystem, name, version FROM dependencies WHERE repo_id=$1 AND ref=$2 ORDER BY ecosystem, name",
      [repo.id, ref],
    );
    if (!rows.length) {
      const deps = await parseManifests(repo.owner_name, repo.name, ref, !!repo.org_id);
      rows = deps.map((d) => ({ ecosystem: d.ecosystem, name: d.name, version: d.version }));
    }
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const headSha = await git(["rev-parse", ref], bare).then((r) => r.stdout.trim()).catch(() => "");
    const sbom = {
      spdxVersion: "SPDX-2.3",
      dataLicense: "CC0-1.0",
      SPDXID: "SPDXRef-DOCUMENT",
      name: `${repo.owner_name}/${repo.name}`,
      documentNamespace: `https://sb-git.local/${repo.owner_name}/${repo.name}/sbom-${headSha.slice(0, 12)}`,
      creationInfo: { created: new Date().toISOString(), creators: ["Tool: SB-Git-1.0"] },
      packages: rows.map((d, i) => ({
        SPDXID: `SPDXRef-Package-${i + 1}`,
        name: d.name,
        versionInfo: d.version || "NOASSERTION",
        supplier: "NOASSERTION",
        downloadLocation: "NOASSERTION",
        filesAnalyzed: false,
        externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: `purl`, referenceLocator: `pkg:${d.ecosystem}/${encodeURIComponent(d.name)}@${encodeURIComponent(d.version || "")}` }],
      })),
    };
    return sbom;
  });
}
