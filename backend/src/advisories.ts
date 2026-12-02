/**
 * SB Git — Dependabot advisory database (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * HONEST SCOPE: the built-in database (backend/src/advisories-data.json) is a
 * curated list of well-known public vulnerabilities (100+ entries across
 * npm, pip, go, cargo, composer and rubygems — see the file for the exact
 * count; the API reports it live). It is NOT the GitHub Advisory Database
 * and does not claim full coverage: a clean scan means "no match in this
 * curated list", not "no known vulnerabilities". The file is
 * human-editable and the API reports the entry count + last update date
 * so the limit is visible. Matching is done against the version DECLARED
 * in the manifest (package.json / requirements.txt / go.mod / Cargo.toml /
 * composer.json / Gemfile) — lockfiles are not resolved.
 */
import * as fs from "fs";
import * as path from "path";
import type { Dep } from "./manifests";
import type { Severity } from "./code-scan";

export interface Advisory {
  id: string;
  ecosystem: string;
  package: string;
  vulnerable: string;
  fixed_version: string;
  severity: Severity;
  summary: string;
  url?: string;
}

export interface AdvisoryDb {
  version: number;
  updated: string;
  note: string;
  advisories: Advisory[];
}

let cached: AdvisoryDb | null = null;

/**
 * Resolve the advisory data file. `tsc` does not copy JSON into dist/,
 * so the compiled backend (dist/advisories.js) falls back to the tracked
 * source file (src/advisories-data.json) — the file is part of the repo
 * checkout in every environment (dev, local dist run, Railway build).
 * Editing the file + restarting the backend picks up changes (the data
 * is read from disk on first load, not inlined at build time).
 */
export function advisoryDbPath(): string {
  const candidates = [
    path.join(__dirname, "advisories-data.json"),
    path.join(__dirname, "..", "src", "advisories-data.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function loadAdvisoryDb(): AdvisoryDb {
  if (cached) return cached;
  const raw = fs.readFileSync(advisoryDbPath(), "utf8");
  cached = JSON.parse(raw) as AdvisoryDb;
  return cached;
}

/** Drop the in-memory cache (used by tests and after an admin reload). */
export function reloadAdvisoryDb(): AdvisoryDb {
  cached = null;
  return loadAdvisoryDb();
}

/* ------------------------------------------------------------------ */
/* Version comparison + range matching                                 */
/* ------------------------------------------------------------------ */

/** Split "1.2.3-beta.1+build" into numeric segments + prerelease tag. */
export function parseVersion(v: string): { nums: number[]; pre: string } {
  const clean = v.trim().replace(/^[v=]+/, "").split("+")[0];
  const [core, pre = ""] = clean.split("-");
  const nums = core.split(".").map((s) => {
    const n = parseInt(s.replace(/[^0-9].*$/, ""), 10);
    return Number.isFinite(n) ? n : 0;
  });
  while (nums.length < 3) nums.push(0);
  return { nums, pre };
}

/** Compare two versions: -1 / 0 / 1. Prerelease < release of same core. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const x = pa.nums[i] || 0;
    const y = pb.nums[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === "") return 1;
  if (pb.pre === "") return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/**
 * Strip a manifest's range prefix to the concrete version it declares:
 * "^4.17.20" -> "4.17.20", "~1.2.3" -> "1.2.3", ">=2.0.0" -> "2.0.0",
 * "1.2.*" -> "1.2", "" -> "" (unknown). A bare "latest"/"*" stays "".
 */
export function declaredVersion(spec: string): string {
  const s = (spec || "").trim();
  if (!s || s === "*" || s === "latest" || s === "x") return "";
  const m = s.match(/(\d+(?:\.\d+)*(?:\.\*)?(?:-[0-9A-Za-z.-]+)?)/);
  if (!m) return "";
  return m[1].replace(/\.\*$/, "");
}

function matchComparator(version: string, op: string, target: string): boolean {
  // Wildcard target like "1.2" (from "1.2.*"): prefix match.
  if (/^\d+(\.\d+)?$/.test(target) && target.split(".").length < 3) {
    const prefix = target.split(".").map(Number);
    const v = parseVersion(version).nums;
    const same = prefix.every((n, i) => v[i] === n);
    if (op === "=" || op === "==" || op === "") return same;
    if (op === ">=") return same || compareVersions(version, target) > 0;
    if (op === "<") return !same && compareVersions(version, target) < 0;
    if (op === "<=") return same || compareVersions(version, target) < 0;
    if (op === ">") return !same && compareVersions(version, target) > 0;
  }
  const c = compareVersions(version, target);
  switch (op) {
    case "<": return c < 0;
    case "<=": return c <= 0;
    case ">": return c > 0;
    case ">=": return c >= 0;
    case "=":
    case "==":
    case "": return c === 0;
    default: return false;
  }
}

/** One AND-group of a range, e.g. ">=1.0.0 <2.0.0" or "^1.2.3" or "<4.17.21". */
export function matchRangeGroup(version: string, group: string): boolean {
  const g = group.trim();
  if (!g || g === "*") return true;
  // Caret / tilde: ^1.2.3 = >=1.2.3 <2.0.0 ; ~1.2.3 = >=1.2.3 <1.3.0
  const caret = g.match(/^\^(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/);
  if (caret) {
    const base = caret[1];
    const major = parseVersion(base).nums[0];
    return compareVersions(version, base) >= 0 && compareVersions(version, `${major + 1}.0.0`) < 0;
  }
  const tilde = g.match(/^~(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/);
  if (tilde) {
    const base = tilde[1];
    const p = parseVersion(base).nums;
    return compareVersions(version, base) >= 0 && compareVersions(version, `${p[0]}.${p[1] + 1}.0`) < 0;
  }
  // Space/comma separated comparators, all must hold (AND).
  const parts = g.split(/[\s,]+/).filter(Boolean);
  return parts.every((part) => {
    const m = part.match(/^(<=|>=|<|>|==|=)?(.+)$/);
    if (!m) return false;
    return matchComparator(version, m[1] || "", m[2]);
  });
}

/** Full range: "||" groups are OR, comparators inside a group are AND. */
export function versionInRange(version: string, range: string): boolean {
  if (!version) return false;
  return range.split("||").some((group) => matchRangeGroup(version, group));
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

export interface DepAlertMatch {
  dep: Dep;
  advisory: Advisory;
}

/** Match parsed dependencies against the built-in advisory database. */
export function matchAdvisories(deps: Dep[], db: AdvisoryDb = loadAdvisoryDb()): DepAlertMatch[] {
  const out: DepAlertMatch[] = [];
  for (const dep of deps) {
    const version = declaredVersion(dep.version);
    if (!version) continue;
    for (const adv of db.advisories) {
      if (adv.ecosystem !== dep.ecosystem) continue;
      if (adv.package.toLowerCase() !== dep.name.toLowerCase()) continue;
      if (versionInRange(version, adv.vulnerable)) out.push({ dep, advisory: adv });
    }
  }
  return out;
}
