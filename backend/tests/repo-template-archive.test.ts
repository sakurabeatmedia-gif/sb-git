/**
 * SB Git — tests/repo-template-archive.test.ts (Tim SB Git Parity, R-7/R-8)
 *
 * PATCH /api/v1/repos/:owner/:repo {archived, is_template},
 * POST .../archive, POST .../unarchive, POST .../generate (gerbang),
 * dan penolakan tulis pada repo yang diarsipkan (branch + commit web).
 *
 * Dijalankan:  cd backend && npx tsx tests/repo-template-archive.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres sungguhan: pola settings-features.test.ts — pool.query
 * dari src/db di-stub dengan data tiruan (satu repo + dua user), dan
 * JWT ditandatangani dengan secret tes. Stub melempar bila route
 * menyentuh query yang tidak dikenal, supaya perubahan jalur di masa
 * depan gagal keras di sini, bukan lolos diam-diam. Satu-satunya
 * sentuhan disk sungguhan: POST /repos (create) menjalankan
 * createBareRepo di REPOS_DIR sementara — itu disengaja, membuktikan
 * pembuatan repo template benar-benar membuat bare repo di disk.
 *
 * Yang diuji:
 *   1. PATCH archived=true oleh owner -> 200 + archived true.
 *   2. PATCH is_template=true oleh owner -> 200 + is_template true.
 *   3. PATCH archived="yes" (bukan boolean) -> 400.
 *   4. PATCH oleh stranger -> 403; anon -> 401.
 *   5. POST /archive oleh owner -> 200 archived true; POST /unarchive
 *      -> 200 archived false (idempotent: archive dua kali tetap 200).
 *   6. POST /archive oleh stranger -> 403.
 *   7. Repo yang diarsipkan: POST git/files -> 403 "has been archived";
 *      POST git/branches -> 403 yang sama.
 *   8. Repo yang TIDAK diarsipkan: POST git/files lolos dari gerbang
 *      arsip (gagal belakangan di plumbing karena bare repo tidak ada
 *      di stub — 400, BUKAN 403 arsip).
 *   9. POST .../generate pada repo BUKAN template -> 400.
 *  10. POST /repos dengan is_template=true -> 201 + is_template true
 *      + bare repo benar-benar ada di disk.
 *  11. GET repo mengembalikan is_template + archived (repoJson).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.ADMIN_JWT_SECRET = "test-admin-jwt-secret-0123456789abcdef";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-0123456789abcdef";
process.env.DATABASE_URL = "postgres://sbgit:sbgit@127.0.0.1:5432/sbgit_test_stub";
process.env.PUBLIC_URL = "http://127.0.0.1:3001";
const REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-tplarch-repos-"));
process.env.REPOS_DIR = REPOS_DIR;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const jwt = require("jsonwebtoken");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const db = require(path.join(__dirname, "..", "src", "db"));

// ---------------------------------------------------------------- fixtures --
const USERS: Record<string, { id: string; username: string; email: string; is_admin: boolean }> = {
  "u-owner": { id: "u-owner", username: "fikri", email: "fikri@example.com", is_admin: false },
  "u-stranger": { id: "u-stranger", username: "stranger", email: "stranger@example.com", is_admin: false },
};

// Satu-satunya baris repos yang dikenal stub; PATCH/archive/generate
// memutasinya supaya GET berikutnya melihat state baru.
const repoState: Record<string, unknown> = {
  id: "r-demo",
  owner_id: "u-owner",
  org_id: null,
  owner_type: "user",
  name: "demo",
  owner_username: "fikri",
  description: "Demo repo",
  website: null,
  visibility: "public",
  default_branch: "main",
  topics: [],
  is_fork: false,
  forked_from: null,
  archived: false,
  is_template: false,
  has_issues: true,
  has_projects: true,
  has_wiki: true,
  has_discussions: false,
  created_at: "2026-12-02T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
};

function tokenFor(userId: string): string {
  return jwt.sign({ sub: userId }, process.env.ADMIN_JWT_SECRET as string);
}

// ---------------------------------------------------------------- stub pool --
const origQuery = db.pool.query.bind(db.pool);
db.pool.query = async (text: string, params: unknown[] = []) => {
  const t = String(text);
  // Auth: SELECT * FROM users WHERE id=$1
  if (t.startsWith("SELECT * FROM users WHERE id=")) {
    const u = USERS[String(params[0])];
    return { rows: u ? [u] : [] };
  }
  // getRepo: personal dulu, lalu fallback org (kosong di stub ini).
  if (t.includes("FROM repos r") && t.includes("JOIN users u") && t.includes("r.org_id IS NULL")) {
    const owner = String(params[0]).toLowerCase();
    const name = String(params[1]);
    if (owner === "fikri" && name === "demo") return { rows: [{ ...repoState }] };
    return { rows: [] };
  }
  if (t.includes("FROM repos r") && t.includes("JOIN orgs o")) return { rows: [] };
  // repoCounts.
  if (t.includes("COUNT(*)::int AS n FROM stars WHERE repo_id=")) return { rows: [{ n: 0 }] };
  if (t.includes("FROM repos WHERE forked_from=")) return { rows: [{ n: 0 }] };
  if (t.includes("COUNT(*)::int AS n FROM watches WHERE repo_id=")) return { rows: [{ n: 0 }] };
  // GET repo: starred / watched / pinned (tanpa try/catch di route).
  if (t.includes("FROM stars WHERE user_id=")) return { rows: [] };
  if (t.includes("FROM watches WHERE user_id=")) return { rows: [] };
  if (t.includes("FROM pins WHERE user_id=")) return { rows: [] };
  // openCounts (route sudah try/catch — kembalikan 0).
  if (t.includes("FROM issues WHERE repo_id=")) return { rows: [{ n: 0 }] };
  if (t.includes("FROM pull_requests WHERE repo_id=")) return { rows: [{ n: 0 }] };
  // PATCH /repos/:owner/:repo — param: [id, desc, website, visibility,
  // default_branch, topics, archived, is_template].
  if (t.startsWith("UPDATE repos SET") && t.includes("archived = COALESCE")) {
    const [, description, website, visibility, defaultBranch, topics, archived, isTemplate] = params as unknown[];
    if (description !== null && description !== undefined) repoState.description = description;
    if (website !== null && website !== undefined) repoState.website = website;
    if (visibility !== null && visibility !== undefined) repoState.visibility = visibility;
    if (defaultBranch !== null && defaultBranch !== undefined) repoState.default_branch = defaultBranch;
    if (topics !== null && topics !== undefined) repoState.topics = topics;
    if (archived !== null && archived !== undefined) repoState.archived = archived;
    if (isTemplate !== null && isTemplate !== undefined) repoState.is_template = isTemplate;
    return { rows: [{ ...repoState }] };
  }
  // POST .../archive|unarchive — param: [id, archived].
  if (t.startsWith("UPDATE repos SET archived=")) {
    repoState.archived = params[1];
    return { rows: [{ ...repoState }] };
  }
  // POST /repos (create) — param: [owner, name, desc, website, visibility, is_template].
  if (t.startsWith("INSERT INTO repos (owner_id, name, description, website, visibility, is_template)")) {
    return {
      rows: [{
        id: "r-new", owner_id: params[0], org_id: null, owner_type: "user",
        name: params[1], description: params[2], website: params[3],
        visibility: params[4], default_branch: "main", topics: [],
        is_fork: false, forked_from: null, archived: false,
        is_template: params[5], has_issues: true, has_projects: true,
        has_wiki: true, has_discussions: false,
        created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z",
      }],
    };
  }
  // Generate: dup check personal.
  if (t.includes("SELECT 1 FROM repos WHERE owner_id=")) return { rows: [] };
  // audit() sudah .catch() sendiri — biarkan melempar di sini.
  void origQuery;
  throw new Error(`stub pool: unknown query: ${t.slice(0, 120)}`);
};

// ------------------------------------------------------------------ harness --
let failures = 0;
let passes = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) {
    passes++;
    console.log(`PASS: ${name}`);
  } else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { registerRepoRoutes } = require(path.join(__dirname, "..", "src", "routes", "repos"));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fastify = require("fastify")({ logger: false });
  registerRepoRoutes(fastify);
  await fastify.ready();

  const ownerAuth = { authorization: `Bearer ${tokenFor("u-owner")}` };
  const strangerAuth = { authorization: `Bearer ${tokenFor("u-stranger")}` };

  // 1-2. PATCH archived + is_template oleh owner.
  let r = await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: ownerAuth, payload: { archived: true },
  });
  check("PATCH archived=true owner -> 200", r.statusCode === 200, `got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  check("PATCH archived=true -> repo.archived true", r.json().repo?.archived === true);
  r = await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: ownerAuth, payload: { archived: false, is_template: true },
  });
  check("PATCH is_template=true owner -> 200", r.statusCode === 200, `got ${r.statusCode}`);
  check("PATCH is_template=true -> repo.is_template true", r.json().repo?.is_template === true);
  check("PATCH is_template=true -> archived kembali false", r.json().repo?.archived === false);

  // 3. Validasi tipe boolean.
  r = await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: ownerAuth, payload: { archived: "yes" },
  });
  check("PATCH archived='yes' -> 400", r.statusCode === 400, `got ${r.statusCode}`);

  // 4. Gerbang akses PATCH.
  r = await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: strangerAuth, payload: { archived: true },
  });
  check("PATCH stranger -> 403", r.statusCode === 403, `got ${r.statusCode}`);
  r = await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    payload: { archived: true },
  });
  check("PATCH anon -> 401", r.statusCode === 401, `got ${r.statusCode}`);

  // 5. POST archive / unarchive (idempotent).
  r = await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/archive", headers: ownerAuth });
  check("POST archive owner -> 200", r.statusCode === 200, `got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  check("POST archive -> archived true", r.json().repo?.archived === true);
  r = await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/archive", headers: ownerAuth });
  check("POST archive 2x (idempotent) -> 200", r.statusCode === 200, `got ${r.statusCode}`);
  r = await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/unarchive", headers: ownerAuth });
  check("POST unarchive owner -> 200", r.statusCode === 200, `got ${r.statusCode}`);
  check("POST unarchive -> archived false", r.json().repo?.archived === false);

  // 6. Gerbang akses archive.
  r = await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/archive", headers: strangerAuth });
  check("POST archive stranger -> 403", r.statusCode === 403, `got ${r.statusCode}`);

  // 7. Repo diarsipkan: tulis ditolak dengan pesan arsip.
  await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/archive", headers: ownerAuth });
  r = await fastify.inject({
    method: "POST", url: "/api/v1/repos/fikri/demo/git/files",
    headers: ownerAuth, payload: { path: "x.txt", content: "x", mode: "create" },
  });
  check("arsip: POST git/files -> 403", r.statusCode === 403, `got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  check("arsip: POST git/files pesan menyebut archived", String(r.body).includes("has been archived"));
  r = await fastify.inject({
    method: "POST", url: "/api/v1/repos/fikri/demo/git/branches",
    headers: ownerAuth, payload: { name: "feat" },
  });
  check("arsip: POST git/branches -> 403", r.statusCode === 403, `got ${r.statusCode}`);
  check("arsip: POST git/branches pesan menyebut archived", String(r.body).includes("has been archived"));

  // 8. Setelah unarchive, gerbang arsip tidak lagi menghalangi.
  await fastify.inject({ method: "POST", url: "/api/v1/repos/fikri/demo/unarchive", headers: ownerAuth });
  r = await fastify.inject({
    method: "POST", url: "/api/v1/repos/fikri/demo/git/files",
    headers: ownerAuth, payload: { path: "x.txt", content: "x", mode: "create" },
  });
  check("unarsip: POST git/files bukan 403 arsip", r.statusCode !== 403, `got ${r.statusCode}: ${r.body.slice(0, 120)}`);

  // 9. Generate dari repo BUKAN template -> 400. (Repo demo sempat
  // dijadikan template di langkah 2 — kembalikan dulu ke false.)
  await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: ownerAuth, payload: { is_template: false },
  });
  r = await fastify.inject({
    method: "POST", url: "/api/v1/repos/fikri/demo/generate",
    headers: ownerAuth, payload: { name: "from-demo" },
  });
  check("generate dari repo non-template -> 400", r.statusCode === 400, `got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  check("generate non-template pesan jelas", String(r.body).includes("not a template"));

  // 10. Buat repo langsung sebagai template.
  r = await fastify.inject({
    method: "POST", url: "/api/v1/repos",
    headers: ownerAuth, payload: { name: "tpl", description: "T", visibility: "public", is_template: true },
  });
  check("POST /repos is_template=true -> 201", r.statusCode === 201, `got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  check("POST /repos is_template=true -> repo.is_template true", r.json().repo?.is_template === true);
  check(
    "POST /repos template -> bare repo ada di disk",
    fs.existsSync(path.join(REPOS_DIR, "fikri", "tpl.git", "HEAD")),
    `REPOS_DIR=${REPOS_DIR}`,
  );

  // 11. GET repo membawa kedua field baru.
  await fastify.inject({
    method: "PATCH", url: "/api/v1/repos/fikri/demo",
    headers: ownerAuth, payload: { is_template: true },
  });
  r = await fastify.inject({ method: "GET", url: "/api/v1/repos/fikri/demo", headers: ownerAuth });
  check("GET repo -> 200", r.statusCode === 200, `got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  check("GET repo -> is_template true", r.json().repo?.is_template === true);
  check("GET repo -> archived false", r.json().repo?.archived === false);

  await fastify.close();
  fs.rmSync(REPOS_DIR, { recursive: true, force: true });
  console.log(`\nrepo-template-archive: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e: Error) => {
  console.error("FAIL: harness error:", e);
  process.exit(1);
});
