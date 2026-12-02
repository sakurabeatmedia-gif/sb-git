/**
 * SB Git — Actions runner helpers (Tim SB Git Lanjutan, ronde 6).
 *
 * Pure helpers shared by the runner (src/runner.ts) and unit tests:
 * resolving `path:` specs (globs, plain files/dirs, `!` negations) to
 * relative file lists, and hashing matched files for cache keys
 * (`${{ hashFiles('...') }}`).
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { globMatch } from "./actions-trigger";

/** All files under root, relative POSIX paths, `.git` skipped. */
export function walkFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".git") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) visit(abs, r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit(root, "");
  return out.sort();
}

/**
 * Resolve a multi-line `path:` spec (actions/cache, upload-artifact)
 * to relative file paths. Each line is a glob (`*`, `**`, `?`), a
 * plain file, a directory (all files under it), or a `!` negation that
 * removes previously included files. Sorted, deduped.
 */
export function resolveArtifactPaths(root: string, spec: string): string[] {
  const lines = spec.split("\n").map((s) => s.trim()).filter(Boolean);
  const all = walkFiles(root);
  const included = new Set<string>();
  for (const line of lines) {
    if (line.startsWith("!")) {
      const pat = line.slice(1).trim();
      const prefix = pat.replace(/\/?$/, "/");
      for (const f of [...included]) {
        if (globMatch(pat, f) || f.startsWith(prefix)) included.delete(f);
      }
      continue;
    }
    if (/[*?[\]]/.test(line)) {
      for (const f of all) if (globMatch(line, f)) included.add(f);
    } else {
      const abs = path.join(root, line);
      if (!fs.existsSync(abs)) continue;
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        const prefix = line.replace(/\/?$/, "/");
        for (const f of all) if (f === line || f.startsWith(prefix)) included.add(f);
      } else if (st.isFile()) {
        included.add(line);
      }
    }
  }
  return [...included].sort();
}

/**
 * sha256 over the sorted matched files (relative path + contents), the
 * way `${{ hashFiles('pattern') }}` works in a cache key. Empty string
 * when nothing matches.
 */
export function hashFilesInDir(root: string, pattern: string): string {
  const files = resolveArtifactPaths(root, pattern);
  if (!files.length) return "";
  const h = crypto.createHash("sha256");
  for (const f of files) {
    h.update(f);
    h.update("\0");
    h.update(fs.readFileSync(path.join(root, f)));
    h.update("\0");
  }
  return h.digest("hex");
}
