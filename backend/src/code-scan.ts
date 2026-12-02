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
 *
 * False-positive reduction (parity/security): built-in code rules only
 * match in real code — a match whose start sits inside a line comment
 * or a string literal is skipped (e.g. the word "eval" in a comment).
 * This is an approximation (no full parser), so some noise remains.
 * Secret rules and custom rules are NOT filtered this way: secrets live
 * inside string literals, and custom rules may intentionally match
 * comments (e.g. TODO/FIXME).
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
  {
    id: "sh-curl-pipe-shell", name: "curl piped into a shell", severity: "high",
    extensions: [".sh"],
    pattern: "\\bcurl\\b[^|]*\\|\\s*(sudo\\s+)?(sh|bash)\\b",
    message: "Piping curl output straight into a shell executes whatever the server returns (supply-chain RCE). Download the script, inspect it, then run it — never curl | sh.",
    cwe: "CWE-829",
  },
  {
    id: "js-settimeout-string", name: "setTimeout/setInterval with a string", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\b(setTimeout|setInterval)\\s*\\(\\s*[\"'`]",
    message: "setTimeout/setInterval with a string argument evaluates the string as code (like eval). Pass a function instead: setTimeout(() => ..., ms).",
    cwe: "CWE-95",
  },
  {
    id: "js-dangerously-set-inner-html", name: "React dangerouslySetInnerHTML", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "dangerouslySetInnerHTML",
    message: "dangerouslySetInnerHTML inserts raw HTML without escaping (XSS). Only use it with sanitized HTML (e.g. DOMPurify), or render text/elements instead.",
    cwe: "CWE-79",
  },
  {
    id: "js-prototype-pollution", name: "Assignment to __proto__", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "(\\[[\"']__proto__[\"']\\]\\s*=|__proto__\\s*=)",
    message: "Assigning to __proto__ can pollute Object.prototype for the whole process. Never assign user-controlled keys; use Object.create(null) or a Map, and reject __proto__/constructor/prototype keys.",
    cwe: "CWE-1321",
  },
  {
    id: "js-unsafe-deserialize", name: "Unsafe deserialization (unserialize/deserialize)", severity: "high",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\b(unserialize|deserialize)\\s*\\(",
    message: "Deserializing untrusted data with unserialize/deserialize can execute arbitrary code. Use JSON.parse or another safe format, and never deserialize data you did not create.",
    cwe: "CWE-502",
  },
  {
    id: "js-ssrf-fetch", name: "fetch/axios with a built URL (SSRF)", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\b(fetch|axios\\.(get|post|put|delete|patch|request))\\s*\\(\\s*(`[^`]*\\$\\{|[^)]*\\+)",
    message: "A URL built from concatenated or interpolated strings and fetched server-side can allow server-side request forgery (SSRF). Validate the URL against an allowlist of hosts and schemes before fetching.",
    cwe: "CWE-918",
  },
  {
    id: "js-path-traversal", name: "File read/write with a built path", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\b(readFileSync|readFile|createReadStream|createWriteStream|sendFile)\\s*\\(\\s*[^)]*\\+",
    message: "A file path built by concatenation can allow path traversal (../) outside the intended directory. Resolve the path and verify it stays inside the allowed base directory.",
    cwe: "CWE-22",
  },
  {
    id: "js-open-redirect", name: "Redirect to a built URL", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\bredirect\\s*\\(\\s*(`[^`]*\\$\\{|[^)]*\\+)",
    message: "Redirecting to a URL built from user input allows open-redirect phishing. Redirect only to relative paths or an allowlist of hosts.",
    cwe: "CWE-601",
  },
  {
    id: "js-shell-true", name: "child_process with shell: true", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "shell\\s*:\\s*true",
    message: "shell: true runs the command through a shell, so interpolated input becomes command injection. Remove shell: true and pass the program + argument array instead; only keep it for a fixed command string.",
    cwe: "CWE-78",
  },
  {
    id: "js-redos-nested-quantifier", name: "Regex with a nested quantifier (ReDoS)", severity: "medium",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "\\/[^\\/\\n]*\\([^()]*[+*][^()]*\\)[+*]",
    message: "A regex with a nested quantifier like (a+)+ can take exponential time on crafted input (ReDoS). Rewrite the pattern without nested quantifiers, or cap input length and add a timeout.",
    cwe: "CWE-1333",
  },
  {
    id: "js-cors-wildcard", name: "Wildcard CORS origin", severity: "low",
    extensions: [".js", ".jsx", ".ts", ".tsx"],
    pattern: "[\"']Access-Control-Allow-Origin[\"']?\\s*[:,=]\\s*[\"']\\*[\"']",
    message: "A wildcard CORS origin lets any site read responses. Restrict Access-Control-Allow-Origin to trusted origins, especially when credentials are involved.",
    cwe: "CWE-942",
  },
  {
    id: "py-os-system", name: "os.system()", severity: "high",
    extensions: [".py"],
    pattern: "\\bos\\.system\\s*\\(",
    message: "os.system() runs the command through a shell: any interpolated input becomes command injection. Use subprocess.run([...], shell=False) with an argument list.",
    cwe: "CWE-78",
  },
  {
    id: "py-os-popen", name: "os.popen()", severity: "high",
    extensions: [".py"],
    pattern: "\\bos\\.popen\\s*\\(",
    message: "os.popen() runs the command through a shell (command injection when input is interpolated). Use subprocess.run([...], shell=False) with an argument list.",
    cwe: "CWE-78",
  },
  {
    id: "py-marshal-loads", name: "marshal.loads() on untrusted data", severity: "high",
    extensions: [".py"],
    pattern: "\\bmarshal\\.(loads?|load)\\s*\\(",
    message: "marshal.loads() on untrusted data is remote code execution — marshal is not safe for untrusted input. Use JSON or another safe format.",
    cwe: "CWE-502",
  },
  {
    id: "py-shelve-open", name: "shelve.open() (pickle-backed)", severity: "medium",
    extensions: [".py"],
    pattern: "\\bshelve\\.open\\s*\\(",
    message: "shelve stores pickled objects: opening a shelve file you did not create can execute code on read. Only open shelve files you created yourself.",
    cwe: "CWE-502",
  },
  {
    id: "py-template-injection", name: "Server-side template injection (render_template_string)", severity: "high",
    extensions: [".py"],
    pattern: "\\brender_template_string\\s*\\(\\s*(f[\"']|[^)]*\\+)",
    message: "render_template_string() with an f-string or concatenation lets template syntax from user input execute code (SSTI). Render templates from files with fixed names and pass user data as variables, never as template source.",
    cwe: "CWE-94",
  },
  {
    id: "py-weak-hash", name: "Weak hash (hashlib MD5/SHA-1)", severity: "medium",
    extensions: [".py"],
    pattern: "\\bhashlib\\.(md5|sha1)\\s*\\(",
    message: "MD5 and SHA-1 are broken for security use (passwords, tokens, signatures). Use hashlib.sha256, or bcrypt/argon2 for passwords.",
    cwe: "CWE-327",
  },
  {
    id: "py-ssl-unverified-context", name: "Unverified SSL context", severity: "medium",
    extensions: [".py"],
    pattern: "\\bssl\\._create_unverified_context\\s*\\(",
    message: "An unverified SSL context disables certificate checks (man-in-the-middle). Use ssl.create_default_context() instead.",
    cwe: "CWE-295",
  },
  {
    id: "py-random-token", name: "random module for a security value", severity: "low",
    extensions: [".py"],
    pattern: "(token|password|secret|api_?key|otp)\\w*\\s*=\\s*random\\.(random|randint|choice|randrange)\\s*\\(",
    message: "The random module is not cryptographically secure — do not use it for tokens or passwords. Use secrets.token_hex / secrets.choice instead.",
    cwe: "CWE-338",
  },
  {
    id: "py-debug-true", name: "Web app run with debug=True", severity: "medium",
    extensions: [".py"],
    pattern: "\\.run\\s*\\([^)]*debug\\s*=\\s*True",
    message: "Running a web app with debug=True in production exposes a debugger console (remote code execution) and stack traces. Never enable debug in production.",
    cwe: "CWE-489",
  },
  {
    id: "py-redos-nested-quantifier", name: "Regex with a nested quantifier (ReDoS)", severity: "medium",
    extensions: [".py"],
    pattern: "\\bre\\.(compile|match|search|fullmatch)\\s*\\(\\s*r?[\"'][^\"']*\\([^)]*[+*][^)]*\\)[+*]",
    message: "A regex with a nested quantifier like (a+)+ can take exponential time on crafted input (ReDoS). Rewrite the pattern without nested quantifiers, or cap input length.",
    cwe: "CWE-1333",
  },
  {
    id: "py-ssrf-urlopen", name: "urlopen() with a built URL (SSRF)", severity: "medium",
    extensions: [".py"],
    pattern: "\\burlopen\\s*\\(\\s*[^)]*\\+",
    message: "A URL built by concatenation and fetched server-side can allow server-side request forgery (SSRF). Validate the URL against an allowlist of hosts and schemes.",
    cwe: "CWE-918",
  },
  {
    id: "py-send-file-concat", name: "send_file() with a built path", severity: "medium",
    extensions: [".py"],
    pattern: "\\bsend_file\\s*\\(\\s*[^)]*(\\+|f[\"'])",
    message: "send_file() with a path built by concatenation or an f-string can allow path traversal. Resolve the path and verify it stays inside the allowed directory, or use send_from_directory().",
    cwe: "CWE-22",
  },
  {
    id: "py-jwt-none", name: "JWT 'none' algorithm accepted", severity: "high",
    extensions: [".py"],
    pattern: "algorithms\\s*=\\s*\\[\\s*[\"']none[\"']",
    message: "Accepting the 'none' JWT algorithm lets anyone forge a token with no signature. Remove 'none' from the allowed algorithms.",
    cwe: "CWE-327",
  },
  {
    id: "go-insecure-tls", name: "TLS verification disabled (InsecureSkipVerify)", severity: "high",
    extensions: [".go"],
    pattern: "InsecureSkipVerify\\s*:\\s*true",
    message: "InsecureSkipVerify disables TLS certificate verification (man-in-the-middle). Remove it in production code.",
    cwe: "CWE-295",
  },
  {
    id: "go-md5-sha1", name: "Weak hash (md5/sha1.New)", severity: "medium",
    extensions: [".go"],
    pattern: "\\b(md5|sha1)\\.New\\s*\\(",
    message: "MD5 and SHA-1 are broken for security use. Use crypto/sha256, or bcrypt/argon2 for passwords.",
    cwe: "CWE-327",
  },
  {
    id: "go-template-html", name: "template.HTML (unescaped HTML)", severity: "medium",
    extensions: [".go"],
    pattern: "\\btemplate\\.HTML\\s*\\(",
    message: "template.HTML marks a string as trusted HTML and bypasses escaping (XSS). Only use it with sanitized HTML.",
    cwe: "CWE-79",
  },
  {
    id: "go-rand-seed", name: "math/rand Seed (predictable RNG)", severity: "low",
    extensions: [".go"],
    pattern: "\\brand\\.Seed\\s*\\(",
    message: "math/rand seeded with a predictable value (e.g. the current time) is not secure. Use crypto/rand for security values.",
    cwe: "CWE-338",
  },
  {
    id: "java-deserialize", name: "Java deserialization (readObject)", severity: "high",
    extensions: [".java"],
    pattern: "\\breadObject\\s*\\(\\s*\\)",
    message: "Java deserialization (readObject) of untrusted data is remote code execution. Do not deserialize untrusted streams; use a safe format (JSON) instead.",
    cwe: "CWE-502",
  },
  {
    id: "java-exec-concat", name: "Runtime.exec() with a built command", severity: "high",
    extensions: [".java"],
    pattern: "Runtime\\.getRuntime\\(\\)\\.exec\\s*\\(\\s*[^)]*\\+",
    message: "Runtime.exec() with a command built by concatenation can allow command injection. Use ProcessBuilder with an argument list.",
    cwe: "CWE-78",
  },
  {
    id: "java-weak-digest", name: "Weak digest (MessageDigest MD5/SHA-1)", severity: "medium",
    extensions: [".java"],
    pattern: "MessageDigest\\.getInstance\\s*\\(\\s*\"(MD5|SHA-1)\"\\s*\\)",
    message: "MD5 and SHA-1 are broken for security use. Use SHA-256, or bcrypt/argon2 for passwords.",
    cwe: "CWE-327",
  },
  {
    id: "java-math-random", name: "Math.random() for a security value", severity: "low",
    extensions: [".java"],
    pattern: "\\bMath\\.random\\s*\\(\\s*\\)",
    message: "Math.random() is not cryptographically secure — do not use it for tokens or passwords. Use java.security.SecureRandom instead.",
    cwe: "CWE-338",
  },
  {
    id: "rb-eval", name: "Ruby eval()", severity: "high",
    extensions: [".rb"],
    pattern: "\\beval\\s*\\(",
    message: "eval() runs arbitrary Ruby code from a string. If any part comes from user input this is remote code execution.",
    cwe: "CWE-95",
  },
  {
    id: "rb-system-concat", name: "Ruby system() with a built command", severity: "high",
    extensions: [".rb"],
    pattern: "\\bsystem\\s*\\(\\s*[^)]*(\\+|#\\{)",
    message: "system() with a command built by concatenation or interpolation runs through a shell (command injection). Pass the program + argument array instead.",
    cwe: "CWE-78",
  },
  {
    id: "rb-yaml-load", name: "YAML.load() (unsafe deserialization)", severity: "high",
    extensions: [".rb"],
    pattern: "\\bYAML\\.load\\s*\\(",
    message: "YAML.load() can construct arbitrary Ruby objects (remote code execution). Use YAML.safe_load() instead.",
    cwe: "CWE-502",
  },
  {
    id: "rb-open-uri-ssrf", name: "URI.open with a built URL (SSRF)", severity: "medium",
    extensions: [".rb"],
    pattern: "\\bURI\\.open\\s*\\(\\s*[^)]*\\+",
    message: "A URL built by concatenation and opened server-side can allow server-side request forgery (SSRF). Validate the URL against an allowlist of hosts and schemes.",
    cwe: "CWE-918",
  },
  {
    id: "php-eval", name: "PHP eval()", severity: "high",
    extensions: [".php"],
    pattern: "\\beval\\s*\\(\\s*\\$",
    message: "eval() runs arbitrary PHP code from a string — remote code execution when the input is user-controlled. Never eval user input.",
    cwe: "CWE-95",
  },
  {
    id: "php-unserialize", name: "PHP unserialize() on user input", severity: "high",
    extensions: [".php"],
    pattern: "\\bunserialize\\s*\\(\\s*\\$",
    message: "unserialize() on user input is remote code execution. Use JSON, or pass allowed_classes to restrict which objects can be created.",
    cwe: "CWE-502",
  },
  {
    id: "php-shell-exec", name: "PHP shell function with user input", severity: "high",
    extensions: [".php"],
    pattern: "\\b(shell_exec|passthru|exec|system)\\s*\\(\\s*\\$",
    message: "Shell functions with user input allow command injection. Escape arguments with escapeshellarg(), or avoid shelling out entirely.",
    cwe: "CWE-78",
  },
  {
    id: "php-sql-concat", name: "PHP SQL built by concatenation", severity: "high",
    extensions: [".php"],
    pattern: "->query\\s*\\(\\s*[^)]*\\.\\s*\\$",
    message: "SQL built by concatenation is vulnerable to SQL injection. Use prepared statements with bound parameters.",
    cwe: "CWE-89",
  },
  {
    id: "php-include-user", name: "PHP include/require of user input", severity: "medium",
    extensions: [".php"],
    pattern: "\\b(include|require)(_once)?\\s*\\(\\s*\\$",
    message: "Including a file path from user input allows local/remote file inclusion. Include only fixed paths from an allowlist.",
    cwe: "CWE-98",
  },
  {
    id: "rs-command-format", name: "Rust Command::new(format!(...))", severity: "medium",
    extensions: [".rs"],
    pattern: "Command::new\\s*\\(\\s*format!",
    message: "Command::new(format!(...)) builds a command from a formatted string; if user input reaches it, arguments can be injected. Pass the program and each argument separately.",
    cwe: "CWE-78",
  },
  {
    id: "cs-sql-concat", name: "C# SQL built by concatenation", severity: "high",
    extensions: [".cs"],
    pattern: "\\bSqlCommand\\s*\\(\\s*[^)]*\\+",
    message: "SQL built by concatenation is vulnerable to SQL injection. Use SqlParameter with placeholders.",
    cwe: "CWE-89",
  },
  {
    id: "cs-process-start", name: "C# Process.Start with a built command", severity: "medium",
    extensions: [".cs"],
    pattern: "Process\\.Start\\s*\\(\\s*[^)]*\\+",
    message: "Process.Start with a command built by concatenation can allow command injection. Pass the program and arguments separately.",
    cwe: "CWE-78",
  },
  {
    id: "c-unsafe-string-func", name: "Unsafe C string function (strcpy/strcat/sprintf/gets)", severity: "high",
    extensions: [".c", ".cpp", ".h"],
    pattern: "\\b(strcpy|strcat|sprintf|gets)\\s*\\(",
    message: "strcpy/strcat/sprintf/gets do not check buffer sizes (buffer overflow). Use strncpy/strncat/snprintf/fgets with explicit lengths.",
    cwe: "CWE-120",
  },
  {
    id: "c-system", name: "C system()", severity: "high",
    extensions: [".c", ".cpp", ".h"],
    pattern: "\\bsystem\\s*\\(",
    message: "system() runs its argument through a shell (command injection). Use exec-family calls with an argument array.",
    cwe: "CWE-78",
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
      const m = re.exec(line);
      if (!m) continue;
      // Built-in code rules only match in real code. Secret rules
      // (id "secret-*") and custom rules ("custom-*") match anywhere:
      // secrets live inside string literals, and custom rules may
      // intentionally match comments (e.g. TODO/FIXME).
      if (!rule.id.startsWith("secret-") && !rule.id.startsWith("custom-")
        && !matchStartsInCode(line, m.index, ext)) continue;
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
  return findings;
}

const SLASH_COMMENT_EXTS = new Set([
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".go", ".java", ".php",
  ".rs", ".cs", ".cpp", ".c", ".h",
]);
const HASH_COMMENT_EXTS = new Set([".py", ".sh", ".rb", ".pl", ".php"]);

/**
 * Is the character at `idx` real code, i.e. not inside a line/block
 * comment and not inside a string literal? Approximation: a single-line
 * scan tracking string state (' " `) with backslash escapes, `//` and
 * `/* ... *\/` comments for C-like languages, `#` comments for
 * Python/shell/Ruby/Perl/PHP. A regex literal containing `//` can fool
 * it (rare); that is a known limitation, not a silent miss — the
 * finding is merely skipped for that line.
 */
export function matchStartsInCode(line: string, idx: number, ext: string): boolean {
  const slashComment = SLASH_COMMENT_EXTS.has(ext);
  const hashComment = HASH_COMMENT_EXTS.has(ext);
  let inStr: string | null = null;
  let i = 0;
  while (i < idx) {
    const ch = line[i];
    if (inStr) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === inStr) inStr = null;
      i++;
      continue;
    }
    if (slashComment && ch === "/" && line[i + 1] === "/") return false;
    if (slashComment && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1 || end >= idx) return false;
      i = end + 2;
      continue;
    }
    if (hashComment && ch === "#") return false;
    if (ch === "'" || ch === '"' || ch === "`") { inStr = ch; i++; continue; }
    i++;
  }
  return inStr === null;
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
