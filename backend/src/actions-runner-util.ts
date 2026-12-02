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
import { execFile } from "child_process";
import { promisify } from "util";
import { globMatch } from "./actions-trigger";

const execFileAsync = promisify(execFile);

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

/**
 * Toolchain detection for `actions/setup-java` / `actions/setup-go`
 * (Tim SB Git Parity, A-6). SB Git never downloads a toolchain: it
 * uses what is already installed on the runner host and says so
 * honestly when nothing is installed. Pure parsing helpers are unit
 * tested; the PATH scan + version probe below are exercised by the
 * E2E script (java/go are absent on the dev VM, so E2E asserts the
 * honest "not installed" failure) and by unit tests with fake bin
 * dirs.
 */

/** `openjdk version "17.0.9" ...` (stderr) -> `17.0.9`. */
export function parseJavaVersion(output: string): string | null {
  const m = output.match(/version\s+"([^"]+)"/) || output.match(/(\d+\.\d+(?:\.\d+)?(?:_\d+)?)/);
  return m ? m[1] : null;
}

/** `go version go1.21.5 linux/amd64` -> `go1.21.5`. */
export function parseGoVersion(output: string): string | null {
  const m = output.match(/\b(go\d+(?:\.\d+)*)/);
  return m ? m[1] : null;
}

/** `/opt/jdk-17/bin/java` -> `/opt/jdk-17`; `/usr/lib/jvm/x/bin/java` -> `/usr/lib/jvm/x`. */
export function resolveJavaHome(javaBinPath: string): string | null {
  try {
    const real = fs.realpathSync(javaBinPath);
    const bin = path.dirname(real);
    if (path.basename(bin) !== "bin") return null;
    return path.dirname(bin);
  } catch {
    return null;
  }
}

/** First executable `name` on PATH (plus `extraDirs`), or null. */
export function findExecutable(name: string, extraDirs?: string[]): string | null {
  const dirs = [...(extraDirs || []), ...(process.env.PATH || "").split(path.delimiter)];
  for (const dir of dirs) {
    if (!dir) continue;
    const cand = path.join(dir, name);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* not here */ }
  }
  return null;
}

export interface DetectedToolchain {
  bin: string;
  version: string;
  /** JAVA_HOME for setup-java; null for go. */
  home: string | null;
}

/**
 * Detect a locally installed JDK. Prefers $JAVA_HOME/bin/java when
 * JAVA_HOME is set and valid, else `java` on PATH. Returns null when
 * no usable java exists — the runner then fails the step with a clear
 * message instead of pretending a JDK was installed.
 */
export async function detectJava(opts?: { javaHome?: string; extraDirs?: string[] }): Promise<DetectedToolchain | null> {
  let bin: string | null = null;
  const home = opts?.javaHome || process.env.JAVA_HOME || "";
  if (home) {
    const cand = path.join(home, "bin", "java");
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      bin = cand;
    } catch { /* fall through to PATH */ }
  }
  bin = bin || findExecutable("java", opts?.extraDirs);
  if (!bin) return null;
  try {
    const { stdout, stderr } = await execFileAsync(bin, ["-version"]);
    const version = parseJavaVersion(`${stdout}\n${stderr}`);
    if (!version) return null;
    return { bin, version, home: resolveJavaHome(bin) };
  } catch {
    return null;
  }
}

/** Detect a locally installed Go toolchain (`go` on PATH). */
export async function detectGo(opts?: { extraDirs?: string[] }): Promise<DetectedToolchain | null> {
  const bin = findExecutable("go", opts?.extraDirs);
  if (!bin) return null;
  try {
    const { stdout } = await execFileAsync(bin, ["version"]);
    const version = parseGoVersion(stdout);
    if (!version) return null;
    return { bin, version, home: null };
  } catch {
    return null;
  }
}
