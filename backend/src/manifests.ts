/**
 * SB Git — dependency manifest parsing (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * Moved out of routes/security.ts so the Dependabot scanner
 * (src/security-scan.ts) can reuse it without a circular import.
 * Parses package.json, requirements.txt, go.mod and Cargo.toml from a
 * bare repo at a ref. Versions are the DECLARED versions from the
 * manifest (no lockfile resolution — see docs/security-scanning.md).
 */
import { repoBarePath, showFile } from "./collab-shared";

export interface Dep {
  ecosystem: string;
  name: string;
  version: string;
  direct: boolean;
  manifest: string;
}

export const MANIFEST_FILES = ["package.json", "requirements.txt", "go.mod", "Cargo.toml"];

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
  return deps;
}
