/**
 * SB Git — dependency manifest parsing (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * Moved out of routes/security.ts so the Dependabot scanner
 * (src/security-scan.ts) can reuse it without a circular import.
 * Parses package.json, requirements.txt, go.mod, Cargo.toml,
 * composer.json and Gemfile from a bare repo at a ref. Versions are
 * the DECLARED versions from the manifest (no lockfile resolution —
 * see docs/security-scanning.md).
 *
 * composer.json: same shape as package.json ("require" /
 * "require-dev" objects); platform packages (php, ext-*, lib-*)
 * are skipped. Gemfile: `gem "name", "~> 1.2.3"` lines; only the
 * first version argument is read (a second upper bound is ignored),
 * and a bare `gem "name"` (no version) parses with an empty version,
 * which never matches an advisory.
 */
import { repoBarePath, showFile } from "./collab-shared";

export interface Dep {
  ecosystem: string;
  name: string;
  version: string;
  direct: boolean;
  manifest: string;
}

export const MANIFEST_FILES = ["package.json", "requirements.txt", "go.mod", "Cargo.toml", "composer.json", "Gemfile"];

export async function parseManifests(
  owner: string,
  repoName: string,
  ref: string,
  isOrg = false,
): Promise<Dep[]> {
  const bare = repoBarePath(owner, repoName, isOrg);
  const deps: Dep[] = [];
  const pkg = await showFile(bare, ref, "package.json");
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      for (const [section, direct] of [["dependencies", true], ["devDependencies", false]] as const) {
        const obj = j[section] as Record<string, string> | undefined;
        if (obj) for (const [name, version] of Object.entries(obj)) deps.push({ ecosystem: "npm", name, version: String(version), direct, manifest: "package.json" });
      }
    } catch { /* invalid package.json: no deps parsed */ }
  }
  const req = await showFile(bare, ref, "requirements.txt");
  if (req) {
    for (const line of req.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || t.startsWith("-")) continue;
      const m = t.match(/^([A-Za-z0-9_.-]+)\s*(?:==|>=|~=|<=|>|<)?\s*([0-9A-Za-z.*+-]*)/);
      if (m) deps.push({ ecosystem: "pip", name: m[1], version: m[2] || "", direct: true, manifest: "requirements.txt" });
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
      if (m && (inRequire || t.startsWith("require "))) deps.push({ ecosystem: "go", name: m[1], version: m[2], direct: true, manifest: "go.mod" });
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
        if (m) deps.push({ ecosystem: "cargo", name: m[1], version: m[2] || m[3] || "", direct: section === "dependencies", manifest: "Cargo.toml" });
      }
    }
  }
  const composer = await showFile(bare, ref, "composer.json");
  if (composer) {
    try {
      const j = JSON.parse(composer);
      for (const [section, direct] of [["require", true], ["require-dev", false]] as const) {
        const obj = j[section] as Record<string, string> | undefined;
        if (!obj) continue;
        for (const [name, version] of Object.entries(obj)) {
          // Platform packages are not real dependencies: php, php-64bit,
          // ext-json, lib-*, hhvm, ... (they never contain a vendor "/",
          // so vendor packages such as phpunit/phpunit are kept).
          if (!name.includes("/") || name === "php" || name.startsWith("php-") || name === "hhvm" || name.startsWith("hhvm-") || name.startsWith("ext-") || name.startsWith("lib-")) continue;
          deps.push({ ecosystem: "composer", name, version: String(version), direct, manifest: "composer.json" });
        }
      }
    } catch { /* invalid composer.json: no deps parsed */ }
  }
  const gemfile = await showFile(bare, ref, "Gemfile");
  if (gemfile) {
    for (const line of gemfile.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || !t.startsWith("gem ")) continue;
      const m = t.match(/^gem\s+["']([^"']+)["']\s*(?:,\s*["']([^"']*)["'])?/);
      if (m) deps.push({ ecosystem: "rubygems", name: m[1], version: m[2] || "", direct: true, manifest: "Gemfile" });
    }
  }
  return deps;
}
