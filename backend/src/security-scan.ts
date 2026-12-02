/**
 * SB Git — Security scan orchestration (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * Wires the code scanner (src/code-scan.ts) and the Dependabot matcher
 * (src/advisories.ts + src/manifests.ts) to the database:
 *  - scanCodeAtRef / scanDepsAtRef: scan a ref, upsert alerts, mark
 *    previously-open alerts "fixed" when their finding is gone.
 *  - runSecurityScansForPush: best-effort entry point for the
 *    post-receive hook and for web commits (plumbing bypasses hooks).
 *    Only the default branch is scanned — alerts are keyed per ref and
 *    the UI lists the default branch.
 *  - createDependabotFixPr: bump the vulnerable dependency in its
 *    manifest on a `dependabot/...` branch and open a PR (Dependabot-
 *    style fix PR). The bump is a targeted text replacement, never a
 *    full-file reformat.
 *
 * Nothing here ever throws to its caller: scan failures are returned
 * as { error } / swallowed by the hook wrapper so a push is never
 * failed by a scan.
 */
import { pool } from "./collab-shared";
import {
  repoBarePath, nextNumber, showFile, logActivity, refSha, refExists,
} from "./collab-shared";
import { commitFilesPlumbing } from "./git";
import { scanTree, snippetHash, type CodeFinding } from "./code-scan";
import { loadAdvisoryDb, matchAdvisories, type Advisory } from "./advisories";
import { parseManifests, type Dep } from "./manifests";
import type { TriggerRepo } from "./actions-trigger";

export interface ScanSummary {
  ref: string;
  commitSha: string;
  filesScanned: number;
  filesSkipped: number;
  rulesApplied: number;
  customRulesApplied: number;
  customRulesErrors: string[];
  findings: number;
  newAlerts: number;
  fixedAlerts: number;
  openAlerts: number;
}

export interface DepScanSummary {
  ref: string;
  commitSha: string;
  dependencies: number;
  matches: number;
  newAlerts: number;
  fixedAlerts: number;
  openAlerts: number;
  advisoryDb: { version: number; updated: string; entries: number };
}

const SEVERITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** Scan a ref for code patterns and sync code_scanning_alerts. */
export async function scanCodeAtRef(repo: TriggerRepo, ref: string, commitSha: string): Promise<ScanSummary> {
  const bare = repoBarePath(repo.owner, repo.name, repo.isOrg);
  const result = await scanTree(bare, ref);
  const seen = new Set<string>();
  let newAlerts = 0;
  for (const f of result.findings) {
    const hash = snippetHash(f.snippet);
    const key = `${f.ruleId}\0${f.file}\0${hash}`;
    seen.add(key);
    const existing = await pool.query<{ id: string; state: string }>(
      `SELECT id, state FROM code_scanning_alerts
        WHERE repo_id=$1 AND ref=$2 AND rule_id=$3 AND file_path=$4 AND snippet_hash=$5`,
      [repo.id, ref, f.ruleId, f.file, hash],
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      // A finding that came back after being fixed reopens; a dismissed
      // alert stays dismissed (a human decided) — the scan only refreshes
      // its location/message.
      await pool.query(
        `UPDATE code_scanning_alerts
            SET state = CASE WHEN state='fixed' THEN 'open' ELSE state END,
                fixed_in_sha = CASE WHEN state='fixed' THEN NULL ELSE fixed_in_sha END,
                line_start=$2, line_end=$3, snippet=$4, message=$5,
                commit_sha=$6, severity=$7, rule_name=$8, updated_at=now()
          WHERE id=$1`,
        [row.id, f.line, f.line, f.snippet, f.message, commitSha, f.severity, f.ruleName],
      );
    } else {
      const n = await nextNumber("code_scanning_alerts", repo.id);
      await pool.query(
        `INSERT INTO code_scanning_alerts
           (repo_id, number, ref, commit_sha, rule_id, rule_name, severity,
            file_path, line_start, line_end, snippet, snippet_hash, message)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [repo.id, n, ref, commitSha, f.ruleId, f.ruleName, f.severity,
          f.file, f.line, f.line, f.snippet, hash, f.message],
      );
      newAlerts++;
    }
  }
  // Previously-open alerts whose finding is gone are fixed by this commit.
  const open = await pool.query<{ id: string; rule_id: string; file_path: string; snippet_hash: string }>(
    "SELECT id, rule_id, file_path, snippet_hash FROM code_scanning_alerts WHERE repo_id=$1 AND ref=$2 AND state='open'",
    [repo.id, ref],
  );
  let fixedAlerts = 0;
  for (const row of open.rows) {
    if (!seen.has(`${row.rule_id}\0${row.file_path}\0${row.snippet_hash}`)) {
      await pool.query(
        "UPDATE code_scanning_alerts SET state='fixed', fixed_in_sha=$2, updated_at=now() WHERE id=$1",
        [row.id, commitSha],
      );
      fixedAlerts++;
    }
  }
  const openCount = await pool.query(
    "SELECT count(*)::int AS c FROM code_scanning_alerts WHERE repo_id=$1 AND ref=$2 AND state='open'",
    [repo.id, ref],
  );
  return {
    ref,
    commitSha,
    filesScanned: result.filesScanned,
    filesSkipped: result.filesSkipped,
    rulesApplied: result.rulesApplied,
    customRulesApplied: result.customRulesApplied,
    customRulesErrors: result.customRulesErrors,
    findings: result.findings.length,
    newAlerts,
    fixedAlerts,
    openAlerts: openCount.rows[0].c,
  };
}

/** Scan a ref's manifests against the advisory DB and sync dependabot_alerts. */
export async function scanDepsAtRef(repo: TriggerRepo, ref: string, commitSha: string): Promise<DepScanSummary> {
  const deps = await parseManifests(repo.owner, repo.name, ref, repo.isOrg);
  // Keep the dependency graph table fresh, like GET .../dependencies?refresh=true.
  await pool.query("DELETE FROM dependencies WHERE repo_id=$1 AND ref=$2", [repo.id, ref]);
  for (const d of deps) {
    await pool.query(
      `INSERT INTO dependencies (repo_id, ref, ecosystem, name, version, direct)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (repo_id, ref, ecosystem, name) DO UPDATE SET version=EXCLUDED.version`,
      [repo.id, ref, d.ecosystem, d.name, d.version, d.direct],
    );
  }
  const db = loadAdvisoryDb();
  const matches = matchAdvisories(deps, db);
  const seen = new Set<string>();
  let newAlerts = 0;
  for (const m of matches) {
    const key = `${m.dep.ecosystem}\0${m.dep.name.toLowerCase()}\0${m.advisory.id}`;
    seen.add(key);
    const existing = await pool.query<{ id: string; state: string }>(
      `SELECT id, state FROM dependabot_alerts
        WHERE repo_id=$1 AND ref=$2 AND ecosystem=$3 AND lower(package_name)=lower($4) AND advisory_id=$5`,
      [repo.id, ref, m.dep.ecosystem, m.dep.name, m.advisory.id],
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      await pool.query(
        `UPDATE dependabot_alerts
            SET state = CASE WHEN state='fixed' THEN 'open' ELSE state END,
                fixed_in_sha = CASE WHEN state='fixed' THEN NULL ELSE fixed_in_sha END,
                installed_version=$2, severity=$3, summary=$4, fixed_version=$5,
                manifest_path=$6, updated_at=now()
          WHERE id=$1`,
        [row.id, m.dep.version, m.advisory.severity, m.advisory.summary, m.advisory.fixed_version, m.dep.manifest],
      );
    } else {
      const n = await nextNumber("dependabot_alerts", repo.id);
      await pool.query(
        `INSERT INTO dependabot_alerts
           (repo_id, number, ref, ecosystem, package_name, installed_version,
            advisory_id, severity, summary, fixed_version, manifest_path)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [repo.id, n, ref, m.dep.ecosystem, m.dep.name, m.dep.version,
          m.advisory.id, m.advisory.severity, m.advisory.summary, m.advisory.fixed_version, m.dep.manifest],
      );
      newAlerts++;
    }
  }
  const open = await pool.query<{ id: string; ecosystem: string; package_name: string; advisory_id: string }>(
    "SELECT id, ecosystem, package_name, advisory_id FROM dependabot_alerts WHERE repo_id=$1 AND ref=$2 AND state='open'",
    [repo.id, ref],
  );
  let fixedAlerts = 0;
  for (const row of open.rows) {
    if (!seen.has(`${row.ecosystem}\0${row.package_name.toLowerCase()}\0${row.advisory_id}`)) {
      await pool.query(
        "UPDATE dependabot_alerts SET state='fixed', fixed_in_sha=$2, updated_at=now() WHERE id=$1",
        [row.id, commitSha],
      );
      fixedAlerts++;
    }
  }
  const openCount = await pool.query(
    "SELECT count(*)::int AS c FROM dependabot_alerts WHERE repo_id=$1 AND ref=$2 AND state='open'",
    [repo.id, ref],
  );
  return {
    ref,
    commitSha,
    dependencies: deps.length,
    matches: matches.length,
    newAlerts,
    fixedAlerts,
    openAlerts: openCount.rows[0].c,
    advisoryDb: { version: db.version, updated: db.updated, entries: db.advisories.length },
  };
}

/**
 * Best-effort scans after a push to the default branch. Returns null
 * when the ref is not the default branch (alerts are keyed per ref and
 * the UI lists the default branch) or when anything fails. Never
 * throws — the caller (hook / web commit) must not fail the push.
 */
export async function runSecurityScansForPush(
  repo: TriggerRepo,
  ref: string,
  newSha: string,
): Promise<{ code: ScanSummary; deps: DepScanSummary } | null> {
  if (ref !== `refs/heads/${repo.defaultBranch}`) return null;
  try {
    const code = await scanCodeAtRef(repo, ref, newSha);
    const deps = await scanDepsAtRef(repo, ref, newSha);
    return { code, deps };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Dependabot fix PR                                                   */
/* ------------------------------------------------------------------ */

/**
 * Targeted version bump inside a manifest's raw text. Returns the new
 * content, or null when the package/version cannot be located safely.
 * Pure function (unit-tested). The fixed version keeps the original
 * range prefix (^ / ~) when one was present.
 */
export function bumpManifestVersion(
  ecosystem: string,
  manifest: string,
  content: string,
  packageName: string,
  fixedVersion: string,
): string | null {
  const esc = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (ecosystem === "npm" || ecosystem === "composer") {
    // "name": "^1.2.3" — keep the ^ / ~ prefix, replace the number part.
    // composer.json has the same shape as package.json.
    const re = new RegExp(`("${esc}"\\s*:\\s*")([\\^~]?)([^"]+)(")`);
    const m = content.match(re);
    if (!m) return null;
    return content.replace(re, `$1$2${fixedVersion}$4`);
  }
  if (ecosystem === "rubygems") {
    // gem "name", "~> 1.2.3" — keep the operator (~>/>=/=/...), replace
    // the version. A bare `gem "name"` (no version) cannot be bumped
    // safely, so it returns null (manual fix).
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(new RegExp(`^([ \\t]*gem[ \\t]+["']${esc}["'][ \\t]*,[ \\t]*["'])([^"']+)(["'])`));
      if (!m) continue;
      const op = (m[2].match(/^(~>|>=|<=|>|<|=|==)?/) || [""])[0];
      lines[i] = lines[i].replace(
        new RegExp(`^([ \\t]*gem[ \\t]+["']${esc}["'][ \\t]*,[ \\t]*["'])([^"']+)(["'])`),
        `$1${op ? `${op} ` : ""}${fixedVersion}$3`,
      );
      return lines.join("\n");
    }
    return null;
  }
  if (ecosystem === "pip") {
    // name==1.2.3 / name>=1.2.3 / name~=1.2.3 (+ optional trailing comment)
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(new RegExp(`^(${esc})\\s*(?:==|>=|~=|<=|>|<|===)?\\s*[^\\s;#]*`));
      if (m && !lines[i].trim().startsWith("#")) {
        lines[i] = lines[i].replace(
          new RegExp(`^(${esc})\\s*(?:==|>=|~=|<=|>|<|===)?\\s*[^\\s;#]*`),
          `$1==${fixedVersion}`,
        );
        return lines.join("\n");
      }
    }
    return null;
  }
  if (ecosystem === "go") {
    // "module v1.2.3" inside require ( ) or a single-line require.
    const re = new RegExp(`^([ \\t]*${esc}[ \\t]+)v?[^ \\t\\r\\n]+`, "m");
    if (!re.test(content)) return null;
    return content.replace(re, `$1v${fixedVersion}`);
  }
  if (ecosystem === "cargo") {
    // name = "1.2.3"  or  name = { version = "1.2.3", ... }
    const plain = new RegExp(`^([ \\t]*${esc}[ \\t]*=[ \\t]*")[^"]+(")`, "m");
    if (plain.test(content)) return content.replace(plain, `$1${fixedVersion}$2`);
    const inline = new RegExp(`^([ \\t]*${esc}[ \\t]*=[ \\t]*\\{[^}]*version[ \\t]*=[ \\t]*")[^"]+(")`, "m");
    if (inline.test(content)) return content.replace(inline, `$1${fixedVersion}$2`);
    return null;
  }
  return null;
}

export interface DependabotAlertRow {
  id: string;
  number: number;
  ecosystem: string;
  package_name: string;
  installed_version: string;
  advisory_id: string;
  severity: string;
  summary: string;
  fixed_version: string;
  state: string;
  fix_pr_number: number | null;
  manifest_path: string;
}

/**
 * Create a Dependabot-style fix PR for an open alert: branch
 * `dependabot/<ecosystem>/<pkg>-<fixed>`, bump the manifest, open a PR
 * as the requesting user. If an open fix PR already exists for the
 * alert, it is returned instead of creating a duplicate.
 */
export async function createDependabotFixPr(
  repo: TriggerRepo,
  alert: DependabotAlertRow,
  actor: { id: string; username: string; email: string },
): Promise<{ prNumber: number; branch: string; alreadyExisted: boolean }> {
  if (alert.state !== "open") throw new Error("only an open Dependabot alert can be fixed");
  if (alert.fix_pr_number) {
    const existing = await pool.query<{ state: string }>(
      "SELECT state FROM prs WHERE repo_id=$1 AND number=$2", [repo.id, alert.fix_pr_number],
    );
    if (existing.rows.length && existing.rows[0].state === "open") {
      return { prNumber: alert.fix_pr_number, branch: "", alreadyExisted: true };
    }
  }
  const bare = repoBarePath(repo.owner, repo.name, repo.isOrg);
  const baseRef = `refs/heads/${repo.defaultBranch}`;
  const baseSha = await refSha(bare, baseRef);
  if (!baseSha) throw new Error(`default branch not found: ${repo.defaultBranch}`);
  const manifestContent = await showFile(bare, baseRef, alert.manifest_path);
  if (manifestContent === null) throw new Error(`manifest not found at ${baseRef}: ${alert.manifest_path}`);
  const bumped = bumpManifestVersion(alert.ecosystem, alert.manifest_path, manifestContent, alert.package_name, alert.fixed_version);
  if (bumped === null) {
    throw new Error(`could not safely bump ${alert.package_name} in ${alert.manifest_path} — fix it manually`);
  }
  const safePkg = alert.package_name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  const branch = `dependabot/${alert.ecosystem}/${safePkg}-${alert.fixed_version}`;
  if (await refExists(bare, `refs/heads/${branch}`)) {
    throw new Error(`branch ${branch} already exists — resolve it first`);
  }
  const sha = await commitFilesPlumbing(bare, {
    baseSha,
    branch,
    files: [{ path: alert.manifest_path, content: bumped, mode: "update" }],
    message: `Bump ${alert.package_name} from ${alert.installed_version} to ${alert.fixed_version}\n\nFixes ${alert.advisory_id}: ${alert.summary}\nCreated by SB Git Dependabot (built-in advisory database).`,
    authorName: actor.username,
    authorEmail: actor.email,
  });
  const n = await nextNumber("prs", repo.id);
  const title = `Bump ${alert.package_name} from ${alert.installed_version} to ${alert.fixed_version}`;
  const body =
    `Bumps [${alert.package_name}](${advisoryUrl(alert.advisory_id)}) from ${alert.installed_version} to ${alert.fixed_version}.\n\n` +
    `**${alert.advisory_id} (${alert.severity})** — ${alert.summary}\n\n` +
    `Fixes Dependabot alert #${alert.number}. Created by SB Git Dependabot from the built-in advisory database ` +
    `(not the full GitHub Advisory Database — see Security > Dependabot).`;
  await pool.query(
    `INSERT INTO prs (repo_id, number, title, body, draft, base_branch, head_branch, head_sha, base_sha, author_id)
     VALUES ($1,$2,$3,$4,false,$5,$6,$7,$8,$9)`,
    [repo.id, n, title, body, repo.defaultBranch, branch, sha, baseSha, actor.id],
  );
  await pool.query(
    "UPDATE dependabot_alerts SET fix_pr_number=$2, updated_at=now() WHERE id=$1",
    [alert.id, n],
  );
  await logActivity(repo.id, actor.id, "dependabot_fix_pr", `Dependabot fix PR #${n}: ${title}`, { number: n }).catch(() => undefined);
  return { prNumber: n, branch, alreadyExisted: false };
}

function advisoryUrl(advisoryId: string): string {
  if (advisoryId.startsWith("GHSA-")) return `https://github.com/advisories/${advisoryId}`;
  if (advisoryId.startsWith("CVE-")) return `https://cve.mitre.org/cgi-bin/cvename.cgi?name=${advisoryId}`;
  return `https://github.com/advisories`;
}

export { SEVERITY_RANK };
export type { CodeFinding, Advisory, Dep };
