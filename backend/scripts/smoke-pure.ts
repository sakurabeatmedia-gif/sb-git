/**
 * Smoke test PURE (tanpa DB, tanpa jaringan, tanpa kredensial) untuk
 * backend domain custom SB Git.
 *
 * Dijalankan dari backend/:  npx tsx scripts/smoke-pure.ts
 * Env disetel DI SINI sebelum require, karena src/env.ts membaca env
 * saat modul pertama kali diimpor (dan menolak start tanpa
 * ADMIN_JWT_SECRET kecuali ALLOW_INSECURE_DEFAULTS=true).
 *
 * Menguji: normalizeHostname, isApex, toUiStatus,
 * buildVerification, effectiveHostname (termasuk gerbang secret),
 * isAppHost, siteNotFoundHtml (escaping).
 * resolvePagesRepo TIDAK diuji di sini (butuh DB) — lihat smoke-http.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-0123456789abcdef";
process.env.DATABASE_URL =
  process.env.DATABASE_URL || "postgres://sbgit@localhost:5432/sbgit";

const host = require(path.join(__dirname, "..", "src", "domains", "host"));
const routes = require(path.join(__dirname, "..", "src", "routes", "domains"));
const util = require(path.join(__dirname, "..", "src", "util"));

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}\n       expected: ${e}\n       actual:   ${a}`);
  }
}

function mockReq(headers: Record<string, string | string[]>): unknown {
  return { headers };
}

console.log("== normalizeHostname ==");
check("www.toko-x.com valid", routes.normalizeHostname("www.toko-x.com"), "www.toko-x.com");
check("uppercase dilowercase", routes.normalizeHostname("WWW.Toko-X.COM"), "www.toko-x.com");
check("apex sbmedia.my.id valid", routes.normalizeHostname("sbmedia.my.id"), "sbmedia.my.id");
check("http:// ditolak", routes.normalizeHostname("https://toko-x.com"), null);
check("wildcard ditolak", routes.normalizeHostname("*.toko-x.com"), null);
check("pages suffix dicadangkan", routes.normalizeHostname("a.pages.sbmedia.my.id"), null);
check("app host dicadangkan", routes.normalizeHostname("git.sbmedia.my.id"), null);
check("IP ditolak", routes.normalizeHostname("127.0.0.1"), null);
check("tanpa titik ditolak", routes.normalizeHostname("localhost"), null);
check("path ditolak", routes.normalizeHostname("toko-x.com/path"), null);
check("kosong ditolak", routes.normalizeHostname(""), null);

console.log("== isApex ==");
check("sbmedia.my.id apex", routes.isApex("sbmedia.my.id"), true);
check("www.sbmedia.my.id bukan apex", routes.isApex("www.sbmedia.my.id"), false);
check("toko-x.com apex", routes.isApex("toko-x.com"), true);
check("www.toko-x.com bukan apex", routes.isApex("www.toko-x.com"), false);
check("a.b.co.id bukan apex", routes.isApex("a.b.co.id"), false);
check("b.co.id apex", routes.isApex("b.co.id"), true);
// GAP-9 (Fase 0): PSL penuh, bukan daftar hardcode — "com.sg" TIDAK
// ada di daftar lama, jadi implementasi lama menjawab false (salah)
// untuk toko.com.sg. PSL menjawab benar.
check("toko.com.sg apex (PSL, bukan di daftar lama)", routes.isApex("toko.com.sg"), true);
check("a.toko.com.sg bukan apex", routes.isApex("a.toko.com.sg"), false);
check("toko.web.id apex", routes.isApex("toko.web.id"), true);

// parsePagesSubdomain DIHAPUS (lihat D4 di src/domains/host.ts): slug
// "<owner>-<repo>" tidak bisa dipecah kembali menjadi owner/repo —
// lastIndexOf("-") ambigu bila owner/repo mengandung strip (mis.
// "fikri-sbmedia-sbmedia-website" bisa dibaca owner "fikri-sbmedia" +
// repo "sbmedia-website" atau owner "fikri-sbmedia-sbmedia" + repo
// "website"). Routing memakai pencocokan slug eksak di SQL
// (resolvePagesRepo, butuh DB — lihat smoke-http.ts), dan siapa pun yang
// butuh owner/repo harus memakai data eksplisit dari objek repo
// (owner_username + name), bukan menebak dari slug. Jadi tidak ada lagi
// yang diuji di sini untuk pemecahan slug.

console.log("== toUiStatus (DB Indonesia -> kosakata dashboard) ==");
check("aktif -> active", routes.toUiStatus("aktif"), "active");
check("menunggu_sertifikat -> waiting_certificate", routes.toUiStatus("menunggu_sertifikat"), "waiting_certificate");
check("belum_terverifikasi -> unverified", routes.toUiStatus("belum_terverifikasi"), "unverified");
check("gagal -> failed", routes.toUiStatus("gagal"), "failed");
check("pending_hapus -> pending", routes.toUiStatus("pending_hapus"), "pending");
check("tak dikenal -> unverified", routes.toUiStatus("aneh"), "unverified");

console.log("== buildVerification ==");
const v = routes.buildVerification("cloudflare", [
  { type: "CNAME", name: "www.toko-x.com", value: "customers.sbmedia.my.id", purpose: "Arahkan domain" },
  { type: "TXT", name: "_cf-custom-hostname.www.toko-x.com", value: "abc123", purpose: "Validasi sertifikat" },
]);
check("target = CNAME value", v.target, "customers.sbmedia.my.id");
check("instructions terisi", v.instructions.length, 2);

console.log("== effectiveHostname (gerbang secret — D1) ==");
const SECRET = "test-edge-secret-0123456789abcdef";
check(
  "tanpa header terusan -> Host mentah",
  host.effectiveHostname(mockReq({ host: "pages-origin.sbmedia.my.id" })),
  "pages-origin.sbmedia.my.id",
);
check(
  "X-SbGit-Original-Host TANPA secret diabaikan (anti-impersonation)",
  host.effectiveHostname(mockReq({ host: "pages-origin.sbmedia.my.id", "x-sbgit-original-host": "toko-x.com" })),
  "pages-origin.sbmedia.my.id",
);
check(
  "X-SbGit-Original-Host + secret SALAH diabaikan",
  host.effectiveHostname(
    mockReq({ host: "pages-origin.sbmedia.my.id", "x-sbgit-original-host": "toko-x.com", "x-sbgit-edge-secret": "salah" }),
  ),
  "pages-origin.sbmedia.my.id",
);
check(
  "X-SbGit-Original-Host + secret BENAR dipakai",
  host.effectiveHostname(
    mockReq({ host: "pages-origin.sbmedia.my.id", "x-sbgit-original-host": "toko-x.com", "x-sbgit-edge-secret": SECRET }),
  ),
  "toko-x.com",
);
check(
  "forwarded multi-nilai: ambil pertama, lowercase, buang port",
  host.effectiveHostname(
    mockReq({
      host: "pages-origin.sbmedia.my.id",
      "x-sbgit-original-host": "WWW.Toko-X.COM:443, lain.example",
      "x-sbgit-edge-secret": SECRET,
    }),
  ),
  "www.toko-x.com",
);
check(
  "forwarded bentuk array: ambil elemen pertama",
  host.effectiveHostname(
    mockReq({
      host: "pages-origin.sbmedia.my.id",
      "x-sbgit-original-host": ["a.example", "b.example"],
      "x-sbgit-edge-secret": SECRET,
    }),
  ),
  "a.example",
);
check(
  "X-Forwarded-Host SELALU diabaikan meski secret benar (Railway menimpanya)",
  host.effectiveHostname(
    mockReq({ host: "pages-origin.sbmedia.my.id", "x-forwarded-host": "toko-x.com", "x-sbgit-edge-secret": SECRET }),
  ),
  "pages-origin.sbmedia.my.id",
);
check(
  "Host ber-port dibuang portnya",
  host.effectiveHostname(mockReq({ host: "example.com:3001" })),
  "example.com",
);

console.log("== isAppHost ==");
check("git.sbmedia.my.id app", host.isAppHost("git.sbmedia.my.id"), true);
check("localhost app", host.isAppHost("localhost"), true);
check("pages-origin app", host.isAppHost("pages-origin.sbmedia.my.id"), true);
check("toko-x.com bukan app", host.isAppHost("toko-x.com"), false);
check("wildcard pages bukan app", host.isAppHost("a-b.pages.sbmedia.my.id"), false);

console.log("== siteNotFoundHtml ==");
const html = host.siteNotFoundHtml('"><script>alert(1)</script>');
check("hostname di-escape (tidak ada <script> mentah)", html.includes("<script>alert(1)"), false);
check("mengandung judul", html.includes("Site not found"), true);

console.log("== canReadRepo: creator Admin/read only for personal repos (3b) ==");
// canReadRepo murni/sinkron (tanpa DB): objek DbUser/DbRepo palsu cukup.
// canWriteRepo (async, butuh DB untuk collaboratorRole/orgRoleFor)
// tercakup lewat e2e PATCH/DELETE/transfer di test-e2e-collab.sh.
const creator = { id: "u-creator", is_admin: false };
const stranger = { id: "u-stranger", is_admin: false };
const siteAdmin = { id: "u-admin", is_admin: true };
function repoFixture(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "r-1", owner_id: "u-creator", org_id: null, owner_type: "user",
    name: "demo", description: null, website: null, visibility: "private",
    default_branch: "main", ...over,
  };
}
check("personal private: creator can read", util.canReadRepo(creator, repoFixture({})), true);
check("personal private: stranger cannot read", util.canReadRepo(stranger, repoFixture({})), false);
check("org private: creator (not a member) cannot read", util.canReadRepo(creator, repoFixture({ org_id: "o-1", owner_type: "org" })), false);
check("org public: anyone can read", util.canReadRepo(stranger, repoFixture({ org_id: "o-1", owner_type: "org", visibility: "public" })), true);
check("org private: site admin can read", util.canReadRepo(siteAdmin, repoFixture({ org_id: "o-1", owner_type: "org" })), true);
check("anon cannot read private", util.canReadRepo(null, repoFixture({})), false);
check("anon can read public", util.canReadRepo(null, repoFixture({ visibility: "public" })), true);

console.log(`\nSMOKE-PURE: ${pass} ok, ${fail} gagal`);
if (fail > 0) process.exit(1);
