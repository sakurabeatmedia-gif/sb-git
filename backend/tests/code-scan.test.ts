/**
 * SB Git — tests/code-scan.test.ts (Tim SB Git Lanjutan, ronde 6, P2-B)
 *
 * Validator pemindai kode (backend/src/code-scan.ts): aturan bawaan
 * menemukan pola berbahaya pada baris yang tepat, pola aman tidak
 * ditandai, dan aturan kustom dari .sbgit/code-scanning.json bekerja
 * (termasuk penolakan JSON/regex tidak valid).
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<redacted>
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres: fungsi ini murni, tidak menyentuh DB/git.
 */
import {
  CODE_SCAN_RULES, secretRules, scanContent, parseCustomRules,
} from "../src/code-scan";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const rules = [...CODE_SCAN_RULES, ...secretRules()];

// --- dangerous patterns are found, on the right line ---
const jsDanger = `const x = 1;
const out = eval(userInput);
console.log("ok");`;
const found = scanContent("src/app.js", jsDanger, rules);
check("js-eval found", found.some((f) => f.ruleId === "js-eval"));
check("js-eval on line 2", found.find((f) => f.ruleId === "js-eval")?.line === 2);
check("js-eval severity high", found.find((f) => f.ruleId === "js-eval")?.severity === "high");
check("safe line not flagged", !found.some((f) => f.line === 3));

const sqlJs = `db.query("SELECT * FROM users WHERE id = " + userId);`;
check("js-sql-concat found", scanContent("a.js", sqlJs, rules).some((f) => f.ruleId === "js-sql-concat"));
const sqlSafe = `db.query("SELECT * FROM users WHERE id = $1", [userId]);`;
check("parameterized query not flagged", !scanContent("a.js", sqlSafe, rules).some((f) => f.ruleId === "js-sql-concat"));

const pyDanger = [
  "import pickle",
  "data = pickle.loads(untrusted)",
  "cursor.execute(f\"SELECT * FROM t WHERE id={uid}\")",
  "subprocess.run(cmd, shell=True)",
  "yaml.load(open('x.yml'))",
].join("\n");
const pyFound = scanContent("app.py", pyDanger, rules);
for (const id of ["py-pickle-loads", "py-sql-format", "py-subprocess-shell", "py-yaml-unsafe-load"]) {
  check(`${id} found`, pyFound.some((f) => f.ruleId === id));
}
const pySafe = [
  "cursor.execute(\"SELECT * FROM t WHERE id=%s\", (uid,))",
  "yaml.safe_load(open('x.yml'))",
].join("\n");
const pySafeFound = scanContent("app.py", pySafe, rules);
check("safe python not flagged", pySafeFound.length === 0);

const goDanger = `rows, _ := db.Query("SELECT * FROM t WHERE id = " + id)`;
check("go-sql-concat found", scanContent("a.go", goDanger, rules).some((f) => f.ruleId === "go-sql-concat"));

// --- secrets are reported as code-scanning alerts (not blocks) ---
const secretJs = `const key = "AKIAIOSFODNN7EXAMPLE";`;
check("AWS key flagged by secret rule", scanContent("a.js", secretJs, rules).some((f) => f.ruleId.startsWith("secret-")));
check("AWS key flagged in .txt/.env too", scanContent("config/keys.txt", "aws_access_key_id = AKIAIOSFODNN7EXAMPLE", rules).some((f) => f.ruleId.startsWith("secret-")));
check("AWS key flagged in .env too", scanContent(".env", "AWS_KEY=AKIAIOSFODNN7EXAMPLE", rules).some((f) => f.ruleId.startsWith("secret-")));
const privKey = `-----BEGIN RSA PRIVATE KEY-----\nMIIE...`;
check("private key flagged critical", scanContent("a.py", privKey, rules).some((f) => f.severity === "critical"));

// --- rules only apply to their extensions ---
check("eval in .md not flagged", scanContent("README.md", "eval(x)", rules).length === 0);
check("eval in .py flagged as py-eval-exec", scanContent("a.py", "eval(x)", rules).some((f) => f.ruleId === "py-eval-exec"));

// --- minified / huge lines are skipped ---
const longLine = `x = "${"a".repeat(3000)}"; eval(x);`;
check("line >2000 chars skipped", scanContent("a.js", longLine, rules).length === 0);

// --- custom rules ---
const custom = parseCustomRules(JSON.stringify({
  patterns: [
    { id: "no-todo-secret", name: "TODO secret", pattern: "TODO.*secret", severity: "low", message: "TODO about a secret", extensions: [".js", ".py"] },
    { id: "bad-regex", pattern: "([", severity: "high" },
    { id: "no-id" },
  ],
}));
check("one valid custom rule parsed", custom.rules.length === 1);
check("custom rule id prefixed", custom.rules[0]?.id === "custom-no-todo-secret");
check("invalid regex + missing id reported", custom.errors.length === 2);
const customFound = scanContent("a.js", "// TODO: rotate the secret\nconst a = 1;", [...rules, ...custom.rules]);
check("custom rule matches", customFound.some((f) => f.ruleId === "custom-no-todo-secret"));
check("custom rule respects extensions", !scanContent("a.go", "// TODO: rotate the secret", [...rules, ...custom.rules]).some((f) => f.ruleId === "custom-no-todo-secret"));

const badJson = parseCustomRules("{ not json");
check("invalid JSON reported, no rules", badJson.rules.length === 0 && badJson.errors.length === 1);
const noPatterns = parseCustomRules(JSON.stringify({ foo: 1 }));
check("missing patterns array reported", noPatterns.rules.length === 0 && noPatterns.errors.length === 1);
const empty = parseCustomRules(null);
check("no custom file = no rules, no errors", empty.rules.length === 0 && empty.errors.length === 0);

// --- built-in rule sanity: ids unique, severities valid ---
const ids = new Set(CODE_SCAN_RULES.map((r) => r.id));
check("built-in rule ids unique", ids.size === CODE_SCAN_RULES.length);
check("built-in rules have messages", CODE_SCAN_RULES.every((r) => r.message.length > 10));
check("all severities valid", [...CODE_SCAN_RULES, ...secretRules()].every((r) => ["low", "medium", "high", "critical"].includes(r.severity)));

if (failures) {
  console.log(`\n${failures} FAILURES`);
  process.exit(1);
}
console.log("\nAll code-scan tests passed.");
