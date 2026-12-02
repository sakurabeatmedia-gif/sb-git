/**
 * SB Git — Code scanning + Dependabot API (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * Code scanning: pattern-based SAST-lite alerts (see src/code-scan.ts —
 * NOT CodeQL, no taint analysis; findings are alerts, never push blocks).
 * Dependabot: alerts from matching manifests against the built-in
 * advisory database (see src/advisories.ts — a small curated list, NOT
 * the GitHub Advisory Database). Both alert lists are per repo + ref;
 * the UI lists the default branch unless `ref` is given.
 */
import type { FastifyInstance } from "fastify";
import { pool } from "../collab-shared";
import {
  badRequest, notFound, requireRepoRead, requireRepoRole, repoBarePath,
  authorEmailForUser,
} from "../collab-shared";
import { CODE_SCAN_RULES, secretRules } from "../code-scan";
import { loadAdvisoryDb } from "../advisories";
import {
  scanCodeAtRef, scanDepsAtRef, createDependabotFixPr,
  type DependabotAlertRow,
} from "../security-scan";
import type { TriggerRepo } from "../actions-trigger";

const SEVERITIES = ["low", "medium", "high", "critical"];
const DISMISS_REASONS = ["false-positive", "wont-fix", "used-in-tests"];

function triggerRepoOf(repo: { id: string; owner_name: string; name: string; org_id: string | null; default_branch: string }): TriggerRepo {
  return { id: repo.id, owner: repo.owner_name, name: repo.name, isOrg: !!repo.org_id, defaultBranch: repo.default_branch };
}

function alertWhere(
  base: string[],
  args: unknown[],
  q: { state?: string; severity?: string; rule?: string; ecosystem?: string },
  kind: "code" | "dep",
): void {
  if (q.state && ["open", "dismissed", "fixed"].includes(q.state)) {
    base.push(`state = $${args.length + 1}`); args.push(q.state);
  }
  if (q.severity && SEVERITIES.includes(q.severity)) {
    base.push(`severity = $${args.length + 1}`); args.push(q.severity);
  }
  if (kind === "code" && q.rule) { base.push(`rule_id = $${args.length + 1}`); args.push(q.rule); }
  if (kind === "dep" && q.ecosystem) { base.push(`ecosystem = $${args.length + 1}`); args.push(q.ecosystem); }
}

export function registerSecurityScanRoutes(app: FastifyInstance): void {
  const base = "/api/v1/repos/:owner/:repo/security";

  // ---- code scanning ----
  app.get(`${base}/code-scanning/rules`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    await requireRepoRead(req, p.owner, p.repo);
    return {
      engine: "SB Git pattern scanner (SAST-lite) — NOT CodeQL. Pattern matching only; no data-flow/taint analysis.",
      rules_count: CODE_SCAN_RULES.length,
      rules: [...CODE_SCAN_RULES, ...secretRules()].map((r) => ({
        id: r.id, name: r.name, severity: r.severity, extensions: r.extensions, message: r.message, cwe: r.cwe || null,
      })),
      custom_rules: {
        file: ".sbgit/code-scanning.json",
        format: '{ "patterns": [ { "id": "...", "name": "...", "pattern": "<regex>", "severity": "low|medium|high|critical", "message": "...", "extensions": [".js"] } ] }',
      },
    };
  });

  app.get(`${base}/code-scanning/alerts`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string; state?: string; severity?: string; rule?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const where = ["repo_id = $1", "ref = $2"];
    const args: unknown[] = [repo.id, ref];
    alertWhere(where, args, q, "code");
    const { rows } = await pool.query(
      `SELECT a.*, u.username AS dismissed_by_name FROM code_scanning_alerts a
        LEFT JOIN users u ON u.id = a.dismissed_by
        WHERE ${where.join(" AND ")}
        ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at DESC
        LIMIT 500`,
      args,
    );
    const counts = await pool.query(
      `SELECT state, count(*)::int AS c FROM code_scanning_alerts WHERE repo_id=$1 AND ref=$2 GROUP BY state`,
      [repo.id, ref],
    );
    return { ref, alerts: rows, counts: Object.fromEntries(counts.rows.map((r) => [r.state, r.c])) };
  });

  app.get(`${base}/code-scanning/alerts/:n`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const { rows } = await pool.query(
      `SELECT a.*, u.username AS dismissed_by_name FROM code_scanning_alerts a
        LEFT JOIN users u ON u.id = a.dismissed_by
        WHERE repo_id=$1 AND ref=$2 AND number=$3`,
      [repo.id, ref, Number(p.n)],
    );
    if (!rows.length) throw notFound("code scanning alert not found");
    return { alert: rows[0] };
  });

  app.patch(`${base}/code-scanning/alerts/:n`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const b = (req.body || {}) as { state?: string; dismissed_reason?: string };
    if (!b.state || !["open", "dismissed"].includes(b.state)) throw badRequest("state must be open or dismissed");
    if (b.state === "dismissed" && b.dismissed_reason && !DISMISS_REASONS.includes(b.dismissed_reason)) {
      throw badRequest("dismissed_reason must be false-positive, wont-fix or used-in-tests");
    }
    const { rows } = await pool.query(
      `UPDATE code_scanning_alerts
          SET state=$4,
              dismissed_reason = CASE WHEN $4='dismissed' THEN $5 ELSE NULL END,
              dismissed_by = CASE WHEN $4='dismissed' THEN $6::uuid ELSE NULL END,
              updated_at=now()
        WHERE repo_id=$1 AND ref=$2 AND number=$3 RETURNING *`,
      [repo.id, ref, Number(p.n), b.state, b.dismissed_reason || "false-positive", user.id],
    );
    if (!rows.length) throw notFound("code scanning alert not found");
    return { alert: rows[0] };
  });

  app.post(`${base}/code-scanning/scan`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { ref?: string };
    const ref = b.ref || `refs/heads/${repo.default_branch}`;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const { refSha } = await import("../collab-shared");
    const sha = await refSha(bare, ref);
    if (!sha) throw badRequest(`ref not found: ${ref}`);
    const summary = await scanCodeAtRef(triggerRepoOf(repo), ref, sha);
    return { scan: summary };
  });

  // ---- Dependabot ----
  app.get(`${base}/dependabot/database`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    await requireRepoRead(req, p.owner, p.repo);
    const db = loadAdvisoryDb();
    return {
      version: db.version,
      updated: db.updated,
      entries: db.advisories.length,
      ecosystems: [...new Set(db.advisories.map((a) => a.ecosystem))],
      note: db.note,
      coverage: "Built-in curated list only. A clean scan means no match in this small list, not that the dependencies have no known vulnerabilities.",
    };
  });

  app.get(`${base}/dependabot/alerts`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string; state?: string; severity?: string; ecosystem?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const where = ["repo_id = $1", "ref = $2"];
    const args: unknown[] = [repo.id, ref];
    alertWhere(where, args, q, "dep");
    const { rows } = await pool.query(
      `SELECT a.*, u.username AS dismissed_by_name FROM dependabot_alerts a
        LEFT JOIN users u ON u.id = a.dismissed_by
        WHERE ${where.join(" AND ")}
        ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at DESC
        LIMIT 500`,
      args,
    );
    const counts = await pool.query(
      `SELECT state, count(*)::int AS c FROM dependabot_alerts WHERE repo_id=$1 AND ref=$2 GROUP BY state`,
      [repo.id, ref],
    );
    return { ref, alerts: rows, counts: Object.fromEntries(counts.rows.map((r) => [r.state, r.c])) };
  });

  app.get(`${base}/dependabot/alerts/:n`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const { rows } = await pool.query(
      `SELECT a.*, u.username AS dismissed_by_name FROM dependabot_alerts a
        LEFT JOIN users u ON u.id = a.dismissed_by
        WHERE repo_id=$1 AND ref=$2 AND number=$3`,
      [repo.id, ref, Number(p.n)],
    );
    if (!rows.length) throw notFound("Dependabot alert not found");
    return { alert: rows[0] };
  });

  app.patch(`${base}/dependabot/alerts/:n`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const b = (req.body || {}) as { state?: string; dismissed_reason?: string };
    if (!b.state || !["open", "dismissed"].includes(b.state)) throw badRequest("state must be open or dismissed");
    if (b.state === "dismissed" && b.dismissed_reason && !DISMISS_REASONS.includes(b.dismissed_reason)) {
      throw badRequest("dismissed_reason must be false-positive, wont-fix or used-in-tests");
    }
    const { rows } = await pool.query(
      `UPDATE dependabot_alerts
          SET state=$4,
              dismissed_reason = CASE WHEN $4='dismissed' THEN $5 ELSE NULL END,
              dismissed_by = CASE WHEN $4='dismissed' THEN $6::uuid ELSE NULL END,
              updated_at=now()
        WHERE repo_id=$1 AND ref=$2 AND number=$3 RETURNING *`,
      [repo.id, ref, Number(p.n), b.state, b.dismissed_reason || "false-positive", user.id],
    );
    if (!rows.length) throw notFound("Dependabot alert not found");
    return { alert: rows[0] };
  });

  app.post(`${base}/dependabot/scan`, async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const b = (req.body || {}) as { ref?: string };
    const ref = b.ref || `refs/heads/${repo.default_branch}`;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const { refSha } = await import("../collab-shared");
    const sha = await refSha(bare, ref);
    if (!sha) throw badRequest(`ref not found: ${ref}`);
    const summary = await scanDepsAtRef(triggerRepoOf(repo), ref, sha);
    return { scan: summary };
  });

  app.post(`${base}/dependabot/alerts/:n/fix`, async (req) => {
    const p = req.params as { owner: string; repo: string; n: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const { rows } = await pool.query(
      "SELECT * FROM dependabot_alerts WHERE repo_id=$1 AND ref=$2 AND number=$3",
      [repo.id, ref, Number(p.n)],
    );
    if (!rows.length) throw notFound("Dependabot alert not found");
    const alert = rows[0] as DependabotAlertRow;
    try {
      const email = await authorEmailForUser(user);
      const result = await createDependabotFixPr(triggerRepoOf(repo), alert, {
        id: user.id, username: user.username, email,
      });
      return {
        fix: result,
        pr_url: `/api/v1/repos/${repo.owner_name}/${repo.name}/pulls/${result.prNumber}`,
        note: result.alreadyExisted
          ? "An open fix PR already exists for this alert — returning it instead of creating a duplicate."
          : "Fix PR created: bumps the dependency to the fixed version on a dependabot/ branch.",
      };
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  });
}
