/**
 * SB Git — tests/pr-fork-protect.test.ts (Tim SB Git Parity — PR & Branch Protection)
 *
 * P-9 (PR lintas fork) + B-4 (require_conversation_resolution +
 * restrict_pushers) — logika murni + mergeBlockers dengan pool stub.
 *
 * Dijalankan:  cd backend && npx tsx tests/pr-fork-protect.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres sungguhan: pool.query dari src/collab-shared di-stub
 * (pola yang sama dengan tests/settings-features.test.ts). Yang diuji:
 *   1. parseHeadSpec: `branch`, `user:branch`, head_repo eksplisit,
 *      dan penolakan bila prefix head != owner head_repo.
 *   2. headLabel: `user:branch` untuk fork, nama branch untuk se-repo.
 *   3. isPusherAllowed (git-hook.ts, pure): daftar kosong = bebas;
 *      pusher tak dikenal + daftar berisi = tolak; cocok username
 *      (case-insensitive, prefix @); cocok slug tim; pemilik repo lolos;
 *      user di luar daftar ditolak.
 *   4. mergeBlockers + require_conversation_resolution: flag ON + 2
 *      komentar belum resolved -> blocker; 0 belum resolved -> lolos;
 *      flag OFF + komentar belum resolved -> lolos; tanpa protection
 *      row -> lolos.
 * Alur HTTP end-to-end (fork -> PR -> diff -> merge, push HTTP yang
 * ditolak/diterima hook) diuji backend/test-e2e-prprotect.sh.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.ADMIN_JWT_SECRET = "test-admin-jwt-secret-0123456789abcdef";
process.env.SBGIT_EDGE_SECRET = "test-sbgit-edge-secret-0123456789abcdef";
process.env.DATABASE_URL = "postgres://sbgit:sbgit@127.0.0.1:5432/sbgit_test";
process.env.PUBLIC_URL = "http://127.0.0.1:3001";

const shared = require(path.join(__dirname, "..", "src", "collab-shared"));
const prs = require(path.join(__dirname, "..", "src", "routes", "prs"));
const hook = require(path.join(__dirname, "..", "src", "git-hook"));

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) { pass++; console.log(`PASS: ${name}`); }
  else {
    fail++; failures.push(name);
    console.log(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  }
}
function eq(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }

// ------------------------------------------------- 1. parseHeadSpec ----
check("parse branch se-repo", eq(prs.parseHeadSpec("feature"), { branch: "feature", headOwner: null, headRepoRef: null }));
check("parse user:branch", eq(prs.parseHeadSpec("alice:feature/x"), { branch: "feature/x", headOwner: "alice", headRepoRef: "alice/" }));
check("parse head_repo eksplisit", eq(prs.parseHeadSpec("feature", "alice/demo"), { branch: "feature", headOwner: "alice", headRepoRef: "alice/demo" }));
check("parse head_repo + prefix cocok", eq(prs.parseHeadSpec("alice:feature", "alice/demo"), { branch: "feature", headOwner: "alice", headRepoRef: "alice/demo" }));
let threw = "";
try { prs.parseHeadSpec("bob:feature", "alice/demo"); } catch (e) { threw = (e as Error).message; }
check("parse prefix != head_repo ditolak", /does not match/.test(threw), threw);
threw = "";
try { prs.parseHeadSpec(":feature"); } catch (e) { threw = (e as Error).message; }
check("parse head kosong ditolak", threw.length > 0, threw);

// ------------------------------------------------------ 2. headLabel ----
check("headLabel fork", prs.headLabel({ head_branch: "fix", head_repo_full_name: "alice/demo" }) === "alice:fix");
check("headLabel se-repo", prs.headLabel({ head_branch: "fix", head_repo_full_name: null }) === "fix");
check("headLabel tanpa kolom fork", prs.headLabel({ head_branch: "fix" }) === "fix");

// ------------------------------------------- 3. isPusherAllowed --------
const allow = hook.isPusherAllowed;
check("allow: daftar kosong", allow([], "alice") === true);
check("allow: daftar null", allow(null, "alice") === true);
check("allow: pusher tak dikenal + daftar berisi", allow(["alice"], null) === false);
check("allow: username cocok", allow(["alice"], "alice") === true);
check("allow: username case-insensitive", allow(["Alice"], "ALICE") === true);
check("allow: prefix @", allow(["@alice"], "alice") === true);
check("allow: user di luar daftar", allow(["alice"], "bob") === false);
check("allow: pemilik repo lolos walau tak ada di daftar", allow(["alice"], "owner1", { ownerNames: ["owner1"] }) === true);
check("allow: anggota tim lolos", allow(["team:core"], "bob", { teamSlugs: ["core"] }) === true);
check("allow: tim org/slug lolos", allow(["acme/core"], "bob", { teamSlugs: ["core"] }) === true);
check("allow: tim yang bukan anggotanya ditolak", allow(["team:core"], "bob", { teamSlugs: ["other"] }) === false);
check("parse team: entri", eq(hook.parseRestrictEntry("team:core"), { kind: "team", org: null, slug: "core" }));
check("parse org/slug entri", eq(hook.parseRestrictEntry("acme/core"), { kind: "team", org: "acme", slug: "core" }));

// --------------------------- 4. mergeBlockers: conversation -----------
let unresolved = 0;
let requireResolution = false;
let hasProtection = true;
shared.pool.query = async (sql: string) => {
  const s = String(sql);
  if (s.includes("FROM branch_protections")) {
    return { rows: hasProtection ? [{ require_reviews: false, required_approvals: 1, require_status_checks: false, require_conversation_resolution: requireResolution }] : [] };
  }
  if (s.includes("FROM pr_comments")) return { rows: [{ c: unresolved }] };
  throw new Error(`unexpected query in stub: ${s.slice(0, 80)}`);
};

async function main() {
  const repo = { id: "r1" };
  const pr = { id: "pr1", base_branch: "main" };
  requireResolution = true; unresolved = 2;
  let b = await prs.mergeBlockers(repo, pr, "abc");
  check("blocker: flag ON + 2 unresolved", b.length === 1 && /2 unresolved conversation/.test(b[0]), b);
  unresolved = 0;
  b = await prs.mergeBlockers(repo, pr, "abc");
  check("blocker: flag ON + 0 unresolved lolos", b.length === 0, b);
  unresolved = 2; requireResolution = false;
  b = await prs.mergeBlockers(repo, pr, "abc");
  check("blocker: flag OFF + 2 unresolved lolos", b.length === 0, b);
  hasProtection = false;
  b = await prs.mergeBlockers(repo, pr, "abc");
  check("blocker: tanpa protection lolos", b.length === 0, b);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log("Failed:", failures.join("; ")); process.exit(1); }
  process.exit(0);
}

main().catch((e) => { console.error("FAIL: harness error", e); process.exit(1); });
