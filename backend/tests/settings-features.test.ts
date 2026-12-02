/**
 * SB Git — tests/settings-features.test.ts (Tim SB Git Lanjutan)
 *
 * GET /api/v1/repos/:owner/:repo/settings/features
 *
 * Dijalankan:  cd backend && npx tsx tests/settings-features.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres sungguhan: pool.query dari src/collab-shared di-stub
 * dengan data tiruan (dua repo + lima user), dan JWT ditandatangani
 * dengan secret tes — jadi yang diuji adalah route + gerbang aksesnya
 * (requireRepoRoleOr404), bukan koneksi DB. Stub melempar bila route
 * menyentuh query yang tidak dikenal, supaya perubahan jalur akses
 * di masa depan gagal keras di sini, bukan lolos diam-diam.
 *
 * Yang diuji:
 *   1. Pemilik repo -> 200 + empat flag persis dari baris repos
 *      (nilai campuran true/false membuktikan respons dibaca dari
 *      DB, bukan konstanta).
 *   2. Kolaborator Admin -> 200, bentuk sama.
 *   3. Site admin (bukan pemilik/kolaborator) -> 404 (ronde 4, TINGGI-2:
 *      bypass is_admin di roleFor DIHAPUS — GitHub tidak punya site
 *      admin yang berkuasa atas repo pengguna).
 *   4. Kolaborator Read -> 404 (di bawah Admin: disembunyikan,
 *      bukan 403 — konvensi semua GET settings).
 *   5. Anon di repo publik -> 404.
 *   6. Anon di repo yang tidak ada -> 404 "repository not found".
 *   7. Token tidak valid -> 404 (optionalAuth -> anon -> 404).
 *   8. Repo dengan semua flag default true -> 200 semua true.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.ADMIN_JWT_SECRET = "test-admin-jwt-secret-0123456789abcdef";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-0123456789abcdef";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/sbgit_test";
process.env.PUBLIC_URL = "http://127.0.0.1:3001";

const jwt = require("jsonwebtoken");
const shared = require(path.join(__dirname, "..", "src", "collab-shared"));

// ---------------------------------------------------------------- fixtures --
const USERS: Record<string, { id: string; username: string; email: string; is_admin: boolean }> = {
  "u-owner": { id: "u-owner", username: "fikri", email: "fikri@example.com", is_admin: false },
  "u-admin": { id: "u-admin", username: "admincol", email: "admincol@example.com", is_admin: false },
  "u-read": { id: "u-read", username: "readcol", email: "readcol@example.com", is_admin: false },
  "u-siteadmin": { id: "u-siteadmin", username: "siteadmin", email: "siteadmin@example.com", is_admin: true },
  "u-stranger": { id: "u-stranger", username: "stranger", email: "stranger@example.com", is_admin: false },
};

const REPOS: Record<string, Record<string, unknown>> = {
  "r-demo": {
    id: "r-demo", owner_id: "u-owner", org_id: null, owner_type: "user",
    name: "demo", owner_name: "fikri", visibility: "public",
    description: null, default_branch: "main", forked_from: null,
    created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z",
    has_issues: true, has_projects: false, has_wiki: true, has_discussions: false,
  },
  "r-defaults": {
    id: "r-defaults", owner_id: "u-owner", org_id: null, owner_type: "user",
    name: "defaults", owner_name: "fikri", visibility: "public",
    description: null, default_branch: "main", forked_from: null,
    created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z",
    has_issues: true, has_projects: true, has_wiki: true, has_discussions: true,
  },
};

// repo_id -> user_id -> role kolaborator
const COLLABS: Record<string, Record<string, string>> = {
  "r-demo": { "u-admin": "Admin", "u-read": "Read" },
  "r-defaults": {},
};

// ------------------------------------------------------------- stub pool ----
shared.pool.query = async (sql: string, params: unknown[] = []) => {
  const s = String(sql);
  if (s.includes("FROM repos r JOIN users u")) {
    const [owner, name] = params as string[];
    const row = Object.values(REPOS).find(
      (r) => String(r.owner_name).toLowerCase() === owner.toLowerCase()
        && String(r.name).toLowerCase() === name.toLowerCase(),
    );
    return { rows: row ? [row] : [] };
  }
  if (s.includes("FROM repos r JOIN orgs o")) return { rows: [] };
  if (s.includes("SELECT id, username, email FROM users WHERE id = $1")) {
    const u = USERS[String(params[0])];
    return { rows: u ? [{ id: u.id, username: u.username, email: u.email }] : [] };
  }
  if (s.includes("SELECT is_admin FROM users WHERE id = $1")) {
    const u = USERS[String(params[0])];
    return { rows: u ? [{ is_admin: u.is_admin }] : [] };
  }
  if (s.includes("SELECT role FROM collaborators WHERE repo_id = $1")) {
    const role = (COLLABS[String(params[0])] || {})[String(params[1])];
    return { rows: role ? [{ role }] : [] };
  }
  if (s.includes("SELECT has_issues, has_projects, has_wiki, has_discussions FROM repos WHERE id=$1")) {
    const r = REPOS[String(params[0])];
    if (!r) return { rows: [] };
    return {
      rows: [{
        has_issues: r.has_issues, has_projects: r.has_projects,
        has_wiki: r.has_wiki, has_discussions: r.has_discussions,
      }],
    };
  }
  throw new Error(`settings-features.test: query tak dikenal di stub: ${s.slice(0, 160)}`);
};

// ------------------------------------------------------------------ checks --
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function tokenFor(userId: string): string {
  return jwt.sign({ sub: userId }, process.env.ADMIN_JWT_SECRET as string);
}

async function main(): Promise<void> {
  const { buildApp } = require(path.join(__dirname, "..", "src", "index"));
  const app = buildApp();
  const base = "/api/v1/repos/fikri/demo/settings/features";

  // 1. Pemilik -> 200 + flag campuran persis dari baris repos.
  let r = await app.inject({ method: "GET", url: base, headers: { authorization: `Bearer ${tokenFor("u-owner")}` } });
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(r.body) as Record<string, unknown>; } catch { /* bukan JSON */ }
  check(
    "pemilik -> 200 + {has_issues:true, has_projects:false, has_wiki:true, has_discussions:false}",
    r.statusCode === 200 && body.has_issues === true && body.has_projects === false
      && body.has_wiki === true && body.has_discussions === false,
    `status=${r.statusCode} body=${r.body}`,
  );

  // 2. Kolaborator Admin -> 200, bentuk sama.
  r = await app.inject({ method: "GET", url: base, headers: { authorization: `Bearer ${tokenFor("u-admin")}` } });
  check("kolaborator Admin -> 200", r.statusCode === 200, `status=${r.statusCode} body=${r.body.slice(0, 120)}`);

  // 3. Site admin (bukan pemilik/kolaborator) -> 404 (ronde 4, TINGGI-2).
  r = await app.inject({ method: "GET", url: base, headers: { authorization: `Bearer ${tokenFor("u-siteadmin")}` } });
  check(
    "site admin (bukan pemilik/kolaborator) -> 404",
    r.statusCode === 404 && r.body.includes("repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 4. Kolaborator Read -> 404 (di bawah Admin: disembunyikan, bukan 403).
  r = await app.inject({ method: "GET", url: base, headers: { authorization: `Bearer ${tokenFor("u-read")}` } });
  check(
    "kolaborator Read -> 404 (bukan 403)",
    r.statusCode === 404 && r.body.includes("repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 5. Anon di repo publik -> 404 (settings disembunyikan, bukan 403).
  r = await app.inject({ method: "GET", url: base });
  check(
    "anon di repo publik -> 404",
    r.statusCode === 404 && r.body.includes("repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 6. Anon di repo yang tidak ada -> 404 "repository not found".
  r = await app.inject({ method: "GET", url: "/api/v1/repos/nope/nope/settings/features" });
  check(
    "repo tak ada -> 404 repository not found",
    r.statusCode === 404 && r.body.includes("repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 7. Token tidak valid -> 404 (optionalAuth -> anon -> 404).
  r = await app.inject({ method: "GET", url: base, headers: { authorization: "Bearer token-palsu" } });
  check(
    "token tidak valid -> 404",
    r.statusCode === 404 && r.body.includes("repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 8. Repo dengan semua flag default true -> 200 semua true.
  r = await app.inject({
    method: "GET",
    url: "/api/v1/repos/fikri/defaults/settings/features",
    headers: { authorization: `Bearer ${tokenFor("u-owner")}` },
  });
  try { body = JSON.parse(r.body) as Record<string, unknown>; } catch { body = {}; }
  check(
    "repo default -> 200 semua flag true",
    r.statusCode === 200 && body.has_issues === true && body.has_projects === true
      && body.has_wiki === true && body.has_discussions === true,
    `status=${r.statusCode} body=${r.body}`,
  );

  await app.close();
  console.log(`\nSETTINGS-FEATURES: ${pass} ok, ${fail} gagal`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error("SETTINGS-FEATURES: error:", (e as Error).message);
  process.exit(1);
});
