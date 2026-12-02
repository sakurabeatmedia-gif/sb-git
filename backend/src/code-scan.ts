/**
 * SB Git — Code scanning (Tim SB Git Lanjutan, ronde 6, P2-B).
 *
 * HONEST SCOPE: this is a local pattern-based static scanner (SAST-lite),
 * NOT GitHub CodeQL. It scans the tree of a ref for well-known dangerous
 * code patterns (eval, SQL string concatenation, shell injection, weak
 * crypto, unsafe deserialization, hardcoded secrets) and reports each
 * match as an alert with file + line. It does NOT do data-flow / taint
 * analysis, so it can miss real bugs and can flag safe code — every
 * finding must be reviewed by a human. Findings are alerts, never a
 * push block (push blocking stays with the pre-receive secret scan).
 *
 * Custom rules: a repo may add `.sbgit/code-scanning.json` at its root:
 *   { "patterns": [ { "id": "custom-no-todo-secret", "name": "...",
 *       "pattern": "TODO.*secret", "severity": "low",
 *       "message": "...", "extensions": [".js", ".py"] } ] }
 * Invalid JSON / invalid regex is ignored and reported in the scan
 * summary (custom_rules_errors) instead of failing the scan.
 */
import * as crypto from "crypto";
import { runOk } from "./util";
import { SECRET_PATTERNS } from "./git";

export type Severity = "low" | "medium" | "high" | "critical";

export interface CodeRule {
  id: string;
  name: string;
  severity: Severity;
  /** file extensions this rule applies to (with leading dot), or ["*"] */
  extensions: string[];
  /** regex source, matched per line (no flags — scanner adds none) */
  pattern: string;
  message: string;
  cwe?: string;
}

export interface CodeFinding {
  ruleId: string;
  ruleName: string;
  severity: Severity;
  file: string;
  line: number;
  snippet: string;
  message: string;
}

/** Built-in rules. Each pattern is deliberately narrow to limit noise. */
export const CODE_SCAN_RULES: CodeRule[] = [
  {
    id: "js-eval", name: "Use of eval()", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\beval\\s*\\(",
    message: "eval() executes arbitrary code from a string. If any part of the string comes from user input this is remote code execution.",
    cwe: "CWE-95",
  },
  {
    id: "js-function-constructor", name: "Function constructor", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\bnew\\s+Function\\s*\\(",
    message: "new Function() is eval() in disguise: it compiles a string into code at runtime.",
    cwe: "CWE-95",
  },
  {
    id: "js-innerhtml", name: "innerHTML assignment", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\.innerHTML\\s*=",
    message: "Assigning to innerHTML with unsanitized data allows cross-site scripting (XSS). Prefer textContent or a sanitizer.",
    cwe: "CWE-79",
  },
  {
    id: "js-document-write", name: "document.write()", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\bdocument\\.write\\s*\\(",
    message: "document.write() with unsanitized data allows cross-site scripting (XSS).",
    cwe: "CWE-79",
  },
  {
    id: "js-sql-concat", name: "SQL query built by concatenation", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\.(query|execute|querySync|executeSync)\\s*\\(\\s*(`[^`]*\\$\\{|[^)]*\\+)",
    message: "SQL built by string concatenation or template interpolation is vulnerable to SQL injection. Use parameterized queries / placeholders.",
    cwe: "CWE-89",
  },
  {
    id: "js-child-process-exec", name: "child_process exec with dynamic command", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\b(exec|execSync|spawn|spawnSync)\\s*\\(\\s*(`[^`]*\\$\\{|[^)]*\\+)",
    message: "Running a shell command built from concatenated or interpolated strings can allow command injection. Prefer execFile/spawn with an argument array.",
    cwe: "CWE-78",
  },
  {
    id: "js-weak-hash", name: "Weak hash (MD5/SHA-1)", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "createHash\\s*\\(\\s*['\"](md5|sha1)['\"]",
    message: "MD5 and SHA-1 are broken for security use (passwords, tokens, signatures). Use SHA-256 or a password hash (bcrypt/argon2).",
    cwe: "CWE-327",
  },
  {
    id: "js-math-random-token", name: "Math.random() for a security value", severity: "low",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "Math\\.random\\s*\\(\\s*\\)",
    message: "Math.random() is not cryptographically secure — do not use it for tokens, passwords or secrets. Use crypto.randomBytes / crypto.getRandomValues.",
    cwe: "CWE-338",
  },
  {
    id: "py-eval-exec", name: "Python eval()/exec()", severity: "high",
    extensions: [".py"],
    pattern: "\\b(eval|exec)\\s*\\(",
    message: "eval()/exec() runs arbitrary Python code from a string. If any part comes from user input this is remote code execution.",
    cwe: "CWE-95",
  },
  {
    id: "py-pickle-loads", name: "pickle.loads() on untrusted data", severity: "high",
    extensions: [".py"],
    pattern: "\\bpickle\\.(loads?|load)\\s*\\(",
    message: "Unpickling untrusted data is remote code execution. Never pickle.loads() data you did not create yourself.",
    cwe: "CWE-502",
  },
  {
    id: "py-sql-format", name: "SQL query built with f-string/format/%", severity: "high",
    extensions: [".py"],
    pattern: "\\.execute\\s*\\(\\s*(f[\"']|[\"'][^\"']*%[^\"']*[\"']\\s*%|[\"'][^\"']*[\"']\\s*\\.format\\s*\\()",
    message: "SQL built with f-strings, % formatting or .format() is vulnerable to SQL injection. Use parameterized queries (placeholders + parameters).",
    cwe: "CWE-89",
  },
  {
    id: "py-subprocess-shell", name: "subprocess with shell=True", severity: "high",
    extensions: [".py"],
    pattern: "shell\\s*=\\s*True",
    message: "shell=True runs the command through a shell: any interpolated user input becomes command injection. Prefer shell=False with an argument list.",
    cwe: "CWE-78",
  },
  {
    id: "py-yaml-unsafe-load", name: "yaml.load() without a safe Loader", severity: "high",
    extensions: [".py"],
    pattern: "\\byaml\\.load\\s*\\(",
    message: "yaml.load() without Loader=yaml.SafeLoader can construct arbitrary Python objects (RCE). Use yaml.safe_load().",
    cwe: "CWE-502",
  },
  {
    id: "py-requests-verify-false", name: "TLS verification disabled (verify=False)", severity: "medium",
    extensions: [".py"],
    pattern: "verify\\s*=\\s*False",
    message: "Disabling TLS certificate verification allows man-in-the-middle attacks. Remove verify=False in production code.",
    cwe: "CWE-295",
  },
  {
    id: "go-sql-concat", name: "Go SQL built by concatenation/Sprintf", severity: "high",
    extensions: [".go"],
    pattern: "\\.(Query|Exec|QueryRow|QueryContext|ExecContext)\\s*\\(\\s*(fmt\\.Sprintf|\"[^\"]*\"\\s*\\+)",
    message: "SQL built by concatenation or fmt.Sprintf is vulnerable to SQL injection. Use placeholders ($1, ?) with arguments.",
    cwe: "CWE-89",
  },
  {
    id: "go-exec-command", name: "Go exec.Command with dynamic input", severity: "medium",
    extensions: [".go"],
    pattern: "exec\\.Command\\s*\\(\\s*(`[^`]*\\$\\{|[^)]*\\+|fmt\\.Sprintf)",
    message: "exec.Command with a command string built from variables can allow command injection. Pass the program and arguments separately.",
    cwe: "CWE-78",
  },
  {
    id: "java-sql-concat", name: "Java SQL built by concatenation", severity: "high",
    extensions: [".java"],
    pattern: "\\.(executeQuery|executeUpdate|execute)\\s*\\(\\s*\"[^\"]*\"\\s*\\+",
    message: "SQL built by string concatenation is vulnerable to SQL injection. Use PreparedStatement with placeholders.",
    cwe: "CWE-89",
  },
  {
    id: "sh-eval", name: "Shell eval", severity: "high",
    extensions: [".sh"],
    pattern: "(^|\\s)eval\\s+",
    message: "eval in a shell script executes its argument as code — dangerous when the argument contains variables.",
    cwe: "CWE-95",
  },
];

/** Secret patterns from the push scanner, re-exposed as code-scanning rules (alerts, not blocks). */
export function secretRules(): CodeRule[] {
  return SECRET_PATTERNS.map((p) => ({
    id: `secret-${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
    name: `Hardcoded secret: ${p.name}`,
    severity: (p.name === "private key" ? "critical" : p.name.includes("token") || p.name.includes("AWS") ? "high" : "medium") as Severity,
    extensions: ["*"],
    pattern: p.source,
    message: `A value matching the shape of "${p.name}" is committed in source code. Revoke it and remove it from history; use environment variables or a secret store instead.`,
    cwe: "CWE-798",
  }));
}

export const MAX_SCAN_FILES = 300;
export const MAX_FILE_BYTES = 200 * 1024;

const SKIP_DIRS = new Set([
  "node_modules", "vendor", "dist", "build", ".git", "__pycache__",
  "target", ".next", "coverage", ".venv", "venv", ".idea", ".vscode",
]);
const SKIP_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock",
  "Gemfile.lock", "poetry.lock", "Pipfile.lock", "go.sum", "Cargo.lock",
]);
const SCANNABLE_EXTS = new Set([
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".java",
  ".rb", ".php", ".rs", ".cs", ".cpp", ".c", ".h", ".sh", ".pl",
  // Text/config files: no code rule applies to them, but the secret
  // rules (extensions ["*"]) do — keys leak into .env/.txt just as
  // easily as into source files.
  ".txt", ".env", ".cfg", ".ini", ".conf", ".yaml", ".yml", ".json",
  ".toml", ".xml", ".properties", ".md",
]);

function isSkipped(path: string): boolean {
  const parts = path.split("/");
  if (parts.some((p) => SKIP_DIRS.has(p))) return true;
  const base = parts[parts.length - 1];
  if (SKIP_FILES.has(base)) return true;
  if (base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
  return !SCANNABLE_EXTS.has(ext);
}

function extOf(path: string): string {
  const base = path.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/** Parse `.sbgit/code-scanning.json` content into extra rules. Never throws. */
export function parseCustomRules(content: string | null): { rules: CodeRule[]; errors: string[] } {
  const rules: CodeRule[] = [];
  const errors: string[] = [];
  if (!content) return { rules, errors };
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (e) {
    return { rules, errors: [`.sbgit/code-scanning.json is not valid JSON: ${(e as Error).message}`] };
  }
  const patterns = (json as { patterns?: unknown })?.patterns;
  if (!Array.isArray(patterns)) {
    return { rules, errors: [".sbgit/code-scanning.json has no top-level \"patterns\" array"] };
  }
  for (const p of patterns as Array<Record<string, unknown>>) {
    if (typeof p?.id !== "string" || typeof p?.pattern !== "string") {
      errors.push("custom pattern skipped: each pattern needs string \"id\" and \"pattern\"");
      continue;
    }
    try {
      new RegExp(p.pattern as string);
    } catch (e) {
      errors.push(`custom pattern "${p.id}" has an invalid regex and was skipped: ${(e as Error).message}`);
      continue;
    }
    const sev = typeof p.severity === "string" && ["low", "medium", "high", "critical"].includes(p.severity)
      ? (p.severity as Severity) : "medium";
    const exts = Array.isArray(p.extensions) && p.extensions.length
      ? (p.extensions as string[]).map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase())
      : ["*"];
    rules.push({
      id: `custom-${String(p.id).replace(/[^a-z0-9_-]+/gi, "-")}`,
      name: typeof p.name === "string" ? p.name : `Custom pattern: ${p.id}`,
      severity: sev,
      extensions: exts,
      pattern: p.pattern as string,
      message: typeof p.message === "string" ? p.message : "Matched a custom code-scanning pattern defined in .sbgit/code-scanning.json.",
    });
  }
  return { rules, errors };
}

export interface ScanOptions {
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface ScanResult {
  filesScanned: number;
  filesSkipped: number;
  findings: CodeFinding[];
  rulesApplied: number;
  customRulesApplied: number;
  customRulesErrors: string[];
}

/** Scan one file's content against the applicable rules. Pure function (unit-tested). */
export function scanContent(path: string, content: string, rules: CodeRule[]): CodeFinding[] {
  const ext = extOf(path);
  const applicable = rules.filter((r) => r.extensions.includes("*") || r.extensions.includes(ext));
  const findings: CodeFinding[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 2000) continue; // minified / generated line: skip, not scan
    for (const rule of applicable) {
      let re: RegExp;
      try {
        re = new RegExp(rule.pattern);
      } catch {
        continue;
      }
      if (re.test(line)) {
        findings.push({
          ruleId: rule.id,
          ruleName: rule.name,
          severity: rule.severity,
          file: path,
          line: i + 1,
          snippet: line.trim().slice(0, 300),
          message: rule.message,
        });
      }
    }
  }
  return findings;
}

async function gitShow(bare: string, ref: string, file: string): Promise<string | null> {
  const r = await runOk("git", ["--git-dir", bare, "show", `${ref}:${file}`]);
  if (r.code !== 0) return null;
  // Binary guard: a NUL byte in the first 8 KiB means binary — skip.
  if (r.stdout.slice(0, 8192).includes("\0")) return null;
  return r.stdout;
}

/** Scan the tree of `ref` in a bare repo. Returns findings + counters. */
export async function scanTree(bare: string, ref: string, opts: ScanOptions = {}): Promise<ScanResult> {
  const maxFiles = opts.maxFiles ?? MAX_SCAN_FILES;
  const maxBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const ls = await runOk("git", ["--git-dir", bare, "ls-tree", "-r", "--name-only", "-z", ref]);
  const allFiles = ls.code === 0 ? ls.stdout.split("\0").filter(Boolean) : [];
  const candidates = allFiles.filter((f) => !isSkipped(f));
  const filesSkipped = allFiles.length - candidates.length;

  // Custom rules from .sbgit/code-scanning.json at the scanned ref.
  const customContent = await gitShow(bare, ref, ".sbgit/code-scanning.json");
  const { rules: customRules, errors: customRulesErrors } = parseCustomRules(customContent);

  const rules = [...CODE_SCAN_RULES, ...secretRules(), ...customRules];
  const findings: CodeFinding[] = [];
  let filesScanned = 0;
  for (const file of candidates.slice(0, maxFiles)) {
    const sizeR = await runOk("git", ["--git-dir", bare, "cat-file", "-s", `${ref}:${file}`]);
    const size = Number(sizeR.stdout.trim());
    if (!Number.isFinite(size) || size > maxBytes) continue;
    const content = await gitShow(bare, ref, file);
    if (content === null) continue;
    filesScanned++;
    findings.push(...scanContent(file, content, rules));
  }
  return {
    filesScanned,
    filesSkipped: filesSkipped + Math.max(0, candidates.length - maxFiles),
    findings,
    rulesApplied: CODE_SCAN_RULES.length + SECRET_PATTERNS.length,
    customRulesApplied: customRules.length,
    customRulesErrors,
  };
}

export function snippetHash(snippet: string): string {
  return crypto.createHash("md5").update(snippet).digest("hex");
}
