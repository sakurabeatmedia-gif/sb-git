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

// --- parity/security: built-in rule set grew 18 -> 64 (S-1) ---
check("built-in rules >= 60", CODE_SCAN_RULES.length >= 60);
check("built-in rules have CWE + fix guidance in message", CODE_SCAN_RULES.every((r) => !!r.cwe && /^CWE-\d+$/.test(r.cwe) && r.message.length > 10));

// --- new JS rules ---
const jsNew = [
  `setTimeout("do(" + x + ")", 100);`,
  `setInterval("tick()", 1000);`,
  `<div dangerouslySetInnerHTML={{ __html: userHtml }} />`,
  `obj["__proto__"] = polluted;`,
  `x.__proto__ = polluted;`,
  `const data = unserialize(userInput);`,
  `const r = await fetch(\`https://api.example.com/\${path}\`);`,
  `const r2 = await axios.get("https://api.example.com/" + path);`,
  `const buf = fs.readFileSync(dir + "/" + name);`,
  `res.redirect("https://evil.example.com/" + next);`,
  `spawn(cmd, { shell: true });`,
  `const re = /(a+)+/;`,
  `res.setHeader("Access-Control-Allow-Origin", "*");`,
].join("\n");
const jsNewFound = scanContent("a.js", jsNew, rules);
for (const id of ["js-settimeout-string", "js-dangerously-set-inner-html", "js-prototype-pollution", "js-unsafe-deserialize", "js-ssrf-fetch", "js-path-traversal", "js-open-redirect", "js-shell-true", "js-redos-nested-quantifier", "js-cors-wildcard"]) {
  check(`${id} found`, jsNewFound.some((f) => f.ruleId === id));
}
const jsNewSafe = [
  `setTimeout(() => doWork(x), 100);`,
  `const r = await fetch("https://api.example.com/fixed");`,
  `const buf = fs.readFileSync(path.join(dir, name));`,
  `res.redirect("/home");`,
  `const re = /a+b/;`,
  `const x = a / (b + c) + d;`,
].join("\n");
const jsNewSafeFound = scanContent("a.js", jsNewSafe, rules);
check("safe JS (new rules) not flagged", jsNewSafeFound.length === 0, jsNewSafeFound.map((f) => f.ruleId).join(","));

// --- new Python rules ---
const pyNew = [
  "os.system('ls ' + user_input)",
  "os.popen('cat ' + f)",
  "data = marshal.loads(blob)",
  "db = shelve.open('x.db')",
  "render_template_string(f'<h1>{name}</h1>')",
  "h = hashlib.md5(b'x').hexdigest()",
  "ctx = ssl._create_unverified_context()",
  "token = random.choice(chars)",
  "app.run(debug=True)",
  "rx = re.compile(r'(a+)+')",
  "resp = urlopen('https://api.example.com/' + path)",
  "return send_file(base + '/' + name)",
  "jwt.decode(t, k, algorithms=['none'])",
].join("\n");
const pyNewFound = scanContent("app.py", pyNew, rules);
for (const id of ["py-os-system", "py-os-popen", "py-marshal-loads", "py-shelve-open", "py-template-injection", "py-weak-hash", "py-ssl-unverified-context", "py-random-token", "py-debug-true", "py-redos-nested-quantifier", "py-ssrf-urlopen", "py-send-file-concat", "py-jwt-none"]) {
  check(`${id} found`, pyNewFound.some((f) => f.ruleId === id));
}
const pyNewSafe = [
  "subprocess.run(['ls', user_input], shell=False)",
  "h = hashlib.sha256(b'x').hexdigest()",
  "ctx = ssl.create_default_context()",
  "token = secrets.token_hex(16)",
  "rx = re.compile(r'a+b')",
  "resp = urlopen('https://api.example.com/fixed')",
  "return send_from_directory(base, name)",
].join("\n");
check("safe python (new rules) not flagged", scanContent("app.py", pyNewSafe, rules).length === 0);

// --- new Go / Java / Ruby / PHP / shell / Rust / C# / C rules ---
check("go-insecure-tls found", scanContent("a.go", "cfg := &tls.Config{InsecureSkipVerify: true}", rules).some((f) => f.ruleId === "go-insecure-tls"));
check("go-md5-sha1 found", scanContent("a.go", "h := md5.New()", rules).some((f) => f.ruleId === "go-md5-sha1"));
check("go-template-html found", scanContent("a.go", "out := template.HTML(userHtml)", rules).some((f) => f.ruleId === "go-template-html"));
check("go-rand-seed found", scanContent("a.go", "rand.Seed(time.Now().UnixNano())", rules).some((f) => f.ruleId === "go-rand-seed"));
check("go sha256 not flagged", scanContent("a.go", "h := sha256.New()", rules).length === 0);
check("java-deserialize found", scanContent("A.java", "Object o = in.readObject();", rules).some((f) => f.ruleId === "java-deserialize"));
check("java-exec-concat found", scanContent("A.java", "Runtime.getRuntime().exec(\"ls \" + dir);", rules).some((f) => f.ruleId === "java-exec-concat"));
check("java-weak-digest found", scanContent("A.java", "MessageDigest.getInstance(\"MD5\");", rules).some((f) => f.ruleId === "java-weak-digest"));
check("java-math-random found", scanContent("A.java", "double r = Math.random();", rules).some((f) => f.ruleId === "java-math-random"));
check("rb-eval found", scanContent("a.rb", "eval(user_code)", rules).some((f) => f.ruleId === "rb-eval"));
check("rb-system-concat found", scanContent("a.rb", "system(\"ls \" + dir)", rules).some((f) => f.ruleId === "rb-system-concat"));
check("rb-yaml-load found", scanContent("a.rb", "YAML.load(File.read('x.yml'))", rules).some((f) => f.ruleId === "rb-yaml-load"));
check("rb-open-uri-ssrf found", scanContent("a.rb", "URI.open(\"https://api.example.com/\" + path)", rules).some((f) => f.ruleId === "rb-open-uri-ssrf"));
check("rb safe_load not flagged", scanContent("a.rb", "YAML.safe_load(File.read('x.yml'))", rules).length === 0);
check("php-eval found", scanContent("a.php", "eval($code);", rules).some((f) => f.ruleId === "php-eval"));
check("php-unserialize found", scanContent("a.php", "unserialize($data);", rules).some((f) => f.ruleId === "php-unserialize"));
check("php-shell-exec found", scanContent("a.php", "shell_exec($cmd);", rules).some((f) => f.ruleId === "php-shell-exec"));
check("php-sql-concat found", scanContent("a.php", "$db->query(\"SELECT * FROM t WHERE id = \" . $id);", rules).some((f) => f.ruleId === "php-sql-concat"));
check("php-include-user found", scanContent("a.php", "include($page);", rules).some((f) => f.ruleId === "php-include-user"));
check("sh-curl-pipe-shell found", scanContent("a.sh", "curl https://example.com/i.sh | sh", rules).some((f) => f.ruleId === "sh-curl-pipe-shell"));
check("rs-command-format found", scanContent("a.rs", "Command::new(format!(\"ls {}\", dir))", rules).some((f) => f.ruleId === "rs-command-format"));
check("cs-sql-concat found", scanContent("a.cs", "var c = new SqlCommand(\"SELECT * FROM t WHERE id = \" + id);", rules).some((f) => f.ruleId === "cs-sql-concat"));
check("cs-process-start found", scanContent("a.cs", "Process.Start(\"cmd.exe /c \" + args);", rules).some((f) => f.ruleId === "cs-process-start"));
check("c-unsafe-string-func found", scanContent("a.c", "strcpy(dst, src);", rules).some((f) => f.ruleId === "c-unsafe-string-func"));
check("c-system found", scanContent("a.c", "system(cmd);", rules).some((f) => f.ruleId === "c-system"));
check("c snprintf not flagged", scanContent("a.c", "snprintf(dst, sizeof dst, \"%s\", src);", rules).length === 0);

// --- false-positive reduction: built-in rules ignore comments/strings ---
check("eval in // comment not flagged", scanContent("a.js", "// do not use eval(x) here", rules).length === 0);
check("eval in /* */ comment not flagged", scanContent("a.js", "/* eval(x) is bad */", rules).length === 0);
check("eval in string literal not flagged", scanContent("a.js", 'const s = "never call eval(x)";', rules).length === 0);
check("eval in # comment (.py) not flagged", scanContent("a.py", "# eval(x) is dangerous", rules).length === 0);
check("eval in string (.py) not flagged", scanContent("a.py", 's = "eval(x)"', rules).length === 0);
check("eval in code after a string still flagged", scanContent("a.js", 'const s = "hi"; eval(x);', rules).some((f) => f.ruleId === "js-eval"));
// Secret rules are NOT filtered (secrets live in strings) — regression:
check("AWS key in string still flagged", scanContent("a.js", 'const key = "AKIAIOSFODNN7EXAMPLE";', rules).some((f) => f.ruleId.startsWith("secret-")));
// Custom rules are NOT filtered (they may intentionally match comments):
check("custom rule on comment still matches", customFound.some((f) => f.ruleId === "custom-no-todo-secret"));

if (failures) {
  console.log(`\n${failures} FAILURES`);
  process.exit(1);
}
console.log("\nAll code-scan tests passed.");
