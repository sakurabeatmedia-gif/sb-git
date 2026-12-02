/**
 * Smoke test service Pages-only (PAGES_SERVICE=1, jalur A — pisah service).
 *
 * Dijalankan dari backend/:  npx tsx scripts/smoke-pages-service.ts
 *
 * Prasyarat:
 *   DATABASE_URL menunjuk Postgres yang bisa dijangkau DAN tabel
 *   custom_domains sudah ada (jalankan `npm run migrate` dulu) DAN
 *   repo fixture `sbmedia/sb-cloud` (publik, berisi /docs/STATUS.md)
 *   masih ada di DB + disk. Bila salah satu tidak ada, skrip ini SKIP
 *   dengan exit code 3 (bukan gagal) dan mencetak alasannya.
 *   Fixture org (butir 11) TIDAK butuh sb-cloud: ia membuat user/org/
 *   repo sendiri lewat API + git CLI (lihat scripts/org-pages-fixture.ts)
 *   dan membersihkannya lagi di akhir. ADMIN_JWT_SECRET diisi default
 *   test-only bila kosong (collab-shared menolak secret pendek);
 *   REPOS_DIR default ../data/repos — direktori fixture dihapus lagi
 *   setelah tes (best effort).
 *
 * Menguji lewat app.inject() (tanpa listen port) pada buildPagesApp():
 *   1. GET /health -> 200 { ok, db: true, service: "sbgit-pages" }.
 *   2. Host wildcard repo yang benar menyajikan file Pages repo itu
 *      (sbmedia-sb-cloud -> /docs/STATUS.md, isi khas repo itu).
 *   3. Host wildcard repo publik lain menyajikan file khas repo ITU
 *      (sbmedia-forgebase -> /docs/ARCHITECTURE.md) dan file itu 404
 *      di repo pertama — bukti slug resolve ke repo yang benar.
 *   4. Host wildcard tak dikenal / host tak dikenal -> 404 HTML bermerek.
 *   5. Host git.sbmedia.my.id -> 308 ke https://git.sbmedia.my.id
 *      (path+query dipertahankan), bukan dashboard dan bukan 404.
 *   6. Host pages-origin tanpa header edge -> 404 HTML (bukan dashboard).
 *   7. Apex pages.sbmedia.my.id -> 404 HTML.
 *   8. Jalur edge Cloudflare (X-SbGit-Original-Host + secret benar)
 *      lewat service Pages -> menyajikan repo; secret salah -> 404.
 *   9. Jalur edge Cloudflare (X-SbGit-Original-Host + secret benar)
 *      lewat service Pages -> menyajikan repo; secret salah -> 404.
 *  10. Permukaan Pages-only: /api/... dan /pages/... berbasis path
 *      TIDAK dilayani (404) — itu tetap tugas service aplikasi.
 *  11. Repo ORG (Opsi 1, resolvePagesRepo cabang org — lihat
 *      scripts/org-pages-fixture.ts): (a) repo org publik tersaji di
 *      `<org>-<repo>.pages.sbmedia.my.id` (200, isi repo org);
 *      (b) repo org privat -> 404; (c) slug pembuat repo org
 *      (`<creator>-<repo>`) -> 404 Site not found (slug-pembuat
 *      dihentikan); (d) tabrakan slug org-repo vs personal
 *      (`<acme>-web` cocok di dua cabang) -> 404 + log
 *      `[pages] ambiguous Pages slug`; (e) custom domain repo org
 *      tetap jalan (200, isi repo org); (f) repo personal tidak
 *      berubah (200, isi repo personal).
 *  12. Regresi: buildApp() penuh tetap menyajikan wildcard yang sama.
 *
 * TIDAK menguji DNS/sertifikat Railway (itu langkah dashboard, lihat
 * docs/pages-service-split.md) dan TIDAK menguji pendaftaran domain
 * sungguhan (butuh token Railway/Cloudflare).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.PAGES_SERVICE = "1";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-0123456789abcdef";
// buildApp() memuat collab-shared yang menolak secret < 32 karakter
// (tidak kenal ALLOW_INSECURE_DEFAULTS) — default test-only lokal.
if (!process.env.ADMIN_JWT_SECRET) {
  process.env.ADMIN_JWT_SECRET = "test-only-local-secret-0123456789abcdef0123456789abcdef";
}

const SECRET = "test-edge-secret-0123456789abcdef";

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

async function main(): Promise<void> {
  const db = require(path.join(__dirname, "..", "src", "db"));
  const { config } = require(path.join(__dirname, "..", "src", "env"));
  const { buildPagesApp, buildApp } = require(path.join(__dirname, "..", "src", "index"));

  // Prasyarat DB + fixture.
  try {
    await db.pool.query("SELECT 1");
    const t = await db.pool.query("SELECT to_regclass('public.custom_domains') AS c");
    if (!t.rows[0]?.c) {
      console.log("SMOKE-PAGES-SERVICE: SKIP — tabel custom_domains belum ada. Jalankan `npm run migrate` dulu.");
      process.exit(3);
    }
    const f = await db.pool.query(
      `SELECT r.id FROM repos r JOIN users u ON u.id = r.owner_id
       WHERE u.username = 'sbmedia' AND r.name = 'sb-cloud' AND r.visibility = 'public'`,
    );
    if (!f.rows.length) {
      console.log("SMOKE-PAGES-SERVICE: SKIP — repo fixture sbmedia/sb-cloud (publik) tidak ada di DB lokal.");
      process.exit(3);
    }
  } catch (e) {
    console.log(
      `SMOKE-PAGES-SERVICE: SKIP — Postgres tidak terjangkau (${(e as Error).message}). ` +
        "Set DATABASE_URL ke Postgres lokal + jalankan `npm run migrate`, lalu ulangi.",
    );
    process.exit(3);
  }

  check("config.pagesService true saat PAGES_SERVICE=1", config.pagesService === true);

  const app = buildPagesApp();
  // Aplikasi penuh dipakai untuk fixture org via API (route /api/v1/orgs
  // tidak ada di service Pages-only) dan untuk regresi butir 12.
  const full = buildApp();

  // 11. Fixture org (Opsi 1) — setup sekali, dipakai butir 11a-11f.
  // Bila setup gagal, laporkan sebagai SATU FAIL dan lanjutkan cek lain
  // (bukan crash) supaya hasil parsial tetap terlihat.
  let orgFx: import("./org-pages-fixture").OrgPagesFixture | null = null;
  let orgFxError = "";
  try {
    const { setupOrgPagesFixture } = require(path.join(__dirname, "org-pages-fixture"));
    orgFx = await setupOrgPagesFixture(full, db, config);
  } catch (e) {
    orgFxError = (e as Error).message;
  }
  check("fixture org Pages siap (user/org/repo via API + gh-pages)", orgFx !== null, orgFxError);

  // 1. /health
  let r = await app.inject({ method: "GET", url: "/health" });
  let body: { ok?: boolean; service?: string; db?: boolean } = {};
  try { body = JSON.parse(r.body) as typeof body; } catch { /* bukan JSON */ }
  check(
    "GET /health -> 200 { ok, service sbgit-pages, db true }",
    r.statusCode === 200 && body.ok === true && body.service === "sbgit-pages" && body.db === true,
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  const CLOUD_HOST = "sbmedia-sb-cloud.pages.sbmedia.my.id";

  // 2. Wildcard menyajikan file Pages repo yang benar.
  r = await app.inject({ method: "GET", url: "/STATUS.md", headers: { host: CLOUD_HOST } });
  check(
    "wildcard sbmedia-sb-cloud /STATUS.md -> 200 isi repo itu",
    r.statusCode === 200 && r.body.includes("SB Cloud — status"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );
  r = await app.inject({ method: "GET", url: "/cloudflare-report.md", headers: { host: CLOUD_HOST } });
  check(
    "wildcard sbmedia-sb-cloud /cloudflare-report.md -> 200",
    r.statusCode === 200 && r.body.includes("Cloudflare How It Works"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 3. Root repo itu 404 "Page not found" (resolve benar, tapi /docs
  //    tidak punya index.html) — bedakan dari "Site not found".
  r = await app.inject({ method: "GET", url: "/", headers: { host: CLOUD_HOST } });
  check(
    "wildcard sbmedia-sb-cloud / -> 404 Page not found (repo ketemu, tanpa index)",
    r.statusCode === 404 && r.body.includes("Page not found") && !r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 4. Repo publik lain: file khas repo ITU dilayani, bukan isi sb-cloud.
  r = await app.inject({ method: "GET", url: "/ARCHITECTURE.md", headers: { host: "sbmedia-forgebase.pages.sbmedia.my.id" } });
  check(
    "wildcard sbmedia-forgebase /ARCHITECTURE.md -> 200 isi forgebase",
    r.statusCode === 200 && r.body.includes("ForgeBase is a self-hosted"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );
  r = await app.inject({ method: "GET", url: "/ARCHITECTURE.md", headers: { host: CLOUD_HOST } });
  check(
    "wildcard sbmedia-sb-cloud /ARCHITECTURE.md -> 404 (file itu milik forgebase)",
    r.statusCode === 404,
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 5. Host tak dikenal -> 404 HTML bermerek.
  r = await app.inject({ method: "GET", url: "/", headers: { host: "nosuchrepo-xyz.pages.sbmedia.my.id" } });
  check(
    "wildcard tak dikenal -> 404 HTML Site not found",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );
  r = await app.inject({ method: "GET", url: "/", headers: { host: "unknown.example.com" } });
  check(
    "host tak dikenal -> 404 HTML Site not found",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 6. Host aplikasi -> 308 ke aplikasi (path+query dipertahankan).
  r = await app.inject({ method: "GET", url: "/", headers: { host: "git.sbmedia.my.id" } });
  check(
    "Host git.sbmedia.my.id / -> 308 ke https://git.sbmedia.my.id/",
    r.statusCode === 308 && r.headers.location === "https://git.sbmedia.my.id/",
    `status=${r.statusCode} location=${r.headers.location}`,
  );
  r = await app.inject({
    method: "GET",
    url: "/pages/fikri-sbmedia/sbmedia-website/?x=1",
    headers: { host: "git.sbmedia.my.id" },
  });
  check(
    "Host git.sbmedia.my.id + path -> 308 dengan path+query dipertahankan",
    r.statusCode === 308 && r.headers.location === "https://git.sbmedia.my.id/pages/fikri-sbmedia/sbmedia-website/?x=1",
    `status=${r.statusCode} location=${r.headers.location}`,
  );

  // 7. Host origin tanpa header edge -> 404 HTML (bukan dashboard).
  r = await app.inject({ method: "GET", url: "/", headers: { host: "pages-origin.sbmedia.my.id" } });
  check(
    "Host pages-origin tanpa header edge -> 404 HTML (bukan dashboard)",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 8. Apex pages -> 404 HTML.
  r = await app.inject({ method: "GET", url: "/", headers: { host: "pages.sbmedia.my.id" } });
  check(
    "apex pages.sbmedia.my.id -> 404 HTML Site not found",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 9. Jalur edge Cloudflare lewat service Pages.
  r = await app.inject({
    method: "GET",
    url: "/STATUS.md",
    headers: {
      host: "pages-origin.sbmedia.my.id",
      "x-sbgit-original-host": CLOUD_HOST,
      "x-sbgit-edge-secret": SECRET,
    },
  });
  check(
    "edge header + secret benar -> 200 isi repo",
    r.statusCode === 200 && r.body.includes("SB Cloud — status"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );
  r = await app.inject({
    method: "GET",
    url: "/STATUS.md",
    headers: {
      host: "pages-origin.sbmedia.my.id",
      "x-sbgit-original-host": CLOUD_HOST,
      "x-sbgit-edge-secret": "secret-salah",
    },
  });
  check(
    "edge header + secret salah -> 404 HTML (spoof ditolak)",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 10. Permukaan Pages-only: API + /pages/ berbasis path tidak dilayani.
  r = await app.inject({ method: "GET", url: "/api/v1/repos/sbmedia/sb-cloud", headers: { host: "localhost" } });
  check(
    "Pages-only: /api/... -> 404 (bukan API)",
    r.statusCode === 404 && !r.body.includes("SB Cloud"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );
  r = await app.inject({ method: "GET", url: "/pages/sbmedia/sb-cloud/STATUS.md", headers: { host: "localhost" } });
  check(
    "Pages-only: /pages/... path-based -> 404 (tetap di service aplikasi)",
    r.statusCode === 404 && !r.body.includes("SB Cloud"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 11. Repo ORG (Opsi 1) — hanya bila fixture siap.
  if (orgFx) {
    // Tangkap console.error selama cek ini untuk asersi log tabrakan (d).
    const errLines: string[] = [];
    const origErr = console.error;
    // eslint-disable-next-line no-console
    console.error = (...a: unknown[]) => { errLines.push(a.map(String).join(" ")); origErr(...a); };
    try {
      const orgHost = `${orgFx.org}-site.pages.sbmedia.my.id`;
      r = await app.inject({ method: "GET", url: "/", headers: { host: orgHost } });
      check(
        "(11a) org publik <org>-<repo> -> 200 isi repo org",
        r.statusCode === 200 && r.body.includes(`ORG SITE ${orgFx.org}/site`),
        `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
      );
      r = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.org}-rahasia.pages.sbmedia.my.id` } });
      check(
        "(11b) org privat <org>-<repo> -> 404",
        r.statusCode === 404,
        `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
      );
      r = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.creator}-site.pages.sbmedia.my.id` } });
      check(
        "(11c) slug-pembuat repo org -> 404 Site not found",
        r.statusCode === 404 && r.body.includes("Site not found"),
        `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
      );
      r = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.acme}-web.pages.sbmedia.my.id` } });
      check(
        "(11d) tabrakan slug org-repo vs personal -> 404 + log ambiguous",
        r.statusCode === 404 && r.body.includes("Site not found") &&
          errLines.some((l) => l.includes(`ambiguous Pages slug "${orgFx!.acme}-web"`)),
        `status=${r.statusCode} err=${JSON.stringify(errLines)}`,
      );
      r = await app.inject({ method: "GET", url: "/", headers: { host: orgFx.customHost } });
      check(
        "(11e) custom domain repo org tetap jalan -> 200 isi repo org",
        r.statusCode === 200 && r.body.includes(`ORG SITE ${orgFx.org}/site`),
        `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
      );
      r = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.creator}-personal-site.pages.sbmedia.my.id` } });
      check(
        "(11f) repo personal tidak berubah -> 200 isi repo personal",
        r.statusCode === 200 && r.body.includes(`PERSONAL ${orgFx.creator}/personal-site`),
        `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
      );
    } finally {
      // eslint-disable-next-line no-console
      console.error = origErr;
    }
  }

  // 12. Regresi: service aplikasi penuh tetap menyajikan wildcard yang sama.
  r = await full.inject({ method: "GET", url: "/STATUS.md", headers: { host: CLOUD_HOST } });
  check(
    "regresi buildApp: wildcard sbmedia-sb-cloud /STATUS.md -> 200",
    r.statusCode === 200 && r.body.includes("SB Cloud — status"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // Bersihkan fixture org (best effort) sebelum ringkasan.
  if (orgFx) {
    try {
      const { cleanupOrgPagesFixture } = require(path.join(__dirname, "org-pages-fixture"));
      await cleanupOrgPagesFixture(db, orgFx);
    } catch (e) {
      console.log(`  (cleanup fixture org gagal, abaikan: ${(e as Error).message})`);
    }
  }

  console.log(`\nSMOKE-PAGES-SERVICE: ${pass} lolos, ${fail} gagal`);
  await db.pool.end().catch(() => undefined);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("SMOKE-PAGES-SERVICE: error tak terduga:", (e as Error).message);
  process.exit(1);
});
