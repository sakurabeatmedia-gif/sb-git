/**
 * Smoke test HTTP (butuh Postgres lokal dengan migrasi 006 diterapkan)
 * untuk backend domain custom SB Git.
 *
 * Dijalankan dari backend/:  npx tsx scripts/smoke-http.ts
 *
 * Prasyarat:
 *   DATABASE_URL menunjuk Postgres yang bisa dijangkau DAN tabel
 *   custom_domains sudah ada (jalankan `npm run migrate` dulu).
 *   Bila DB tidak terjangkau / tabel belum ada, skrip ini SKIP dengan
 *   exit code 3 (bukan gagal) dan mencetak alasannya.
 *
 * Menguji lewat app.inject() (tanpa listen port):
 *   1. Host tak dikenal -> 404 HTML bermerek SB Git.
 *   2. X-SbGit-Original-Host palsu TANPA secret -> tetap 404 HTML (bukan repo).
 *   2b. X-Forwarded-Host palsu (bahkan + secret benar) -> DIABAIKAN:
 *       Railway menimpa header itu, jadi bukan kanal trust.
 *   3. X-SbGit-Original-Host + secret BENAR + hostname tak dikenal -> 404 HTML
 *      (secret diterima, tapi hostname tetap tidak resolve).
 *   4. Host origin TANPA secret -> alur dashboard (BUKAN Pages 404):
 *      membuktikan gerbang secret membedakan kedua kasus di atas.
 *   5. Host aplikasi -> dashboard (bukan Pages 404).
 *   6. GET daftar domain repo tak ada -> 404 Repository not found.
 *   7. Alias base /domains berperilaku sama dengan /settings/domains.
 *   8. GET /health -> 200 { ok, db: true }.
 *
 * TIDAK menguji pendaftaran domain sungguhan (butuh token Railway /
 * Cloudflare) dan TIDAK menguji penyajian repo (butuh repo + gh-pages
 * di disk) — itu ranah uji go/no-go #1/#3.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-0123456789abcdef";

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
  const { buildApp } = require(path.join(__dirname, "..", "src", "index"));

  // Prasyarat DB.
  try {
    await db.pool.query("SELECT 1");
    const t = await db.pool.query("SELECT to_regclass('public.custom_domains') AS c");
    if (!t.rows[0]?.c) {
      console.log("SMOKE-HTTP: SKIP — tabel custom_domains belum ada. Jalankan `npm run migrate` dulu.");
      process.exit(3);
    }
  } catch (e) {
    console.log(
      `SMOKE-HTTP: SKIP — Postgres tidak terjangkau (${(e as Error).message}). ` +
        "Set DATABASE_URL ke Postgres lokal + jalankan `npm run migrate`, lalu ulangi.",
    );
    process.exit(3);
  }

  const app = buildApp();

  // 1. Host tak dikenal -> 404 HTML bermerek.
  let r = await app.inject({ method: "GET", url: "/", headers: { host: "unknown.example.com" } });
  check(
    "host tak dikenal -> 404 HTML SB Git",
    r.statusCode === 404 && String(r.headers["content-type"] || "").includes("text/html") && r.body.includes("Site not found"),
    `status=${r.statusCode} ct=${r.headers["content-type"]}`,
  );

  // 2. Spoof X-SbGit-Original-Host tanpa secret -> tetap 404 HTML.
  r = await app.inject({
    method: "GET",
    url: "/",
    headers: { host: "pages-origin.sbmedia.my.id", "x-sbgit-original-host": "unknown.example.com" },
  });
  check(
    "spoof X-SbGit-Original-Host tanpa secret diabaikan (404 HTML)",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 2b. X-Forwarded-Host palsu bahkan + secret benar -> DIABAIKAN
  // (Railway menimpa header itu; Host origin -> dashboard biasa).
  r = await app.inject({
    method: "GET",
    url: "/",
    headers: {
      host: "pages-origin.sbmedia.my.id",
      "x-forwarded-host": "unknown.example.com",
      "x-sbgit-edge-secret": SECRET,
    },
  });
  check(
    "X-Forwarded-Host palsu + secret benar tetap diabaikan (dashboard 200)",
    r.statusCode === 200 && !r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 3. Secret benar + hostname tak dikenal -> tetap 404 HTML.
  r = await app.inject({
    method: "GET",
    url: "/",
    headers: {
      host: "pages-origin.sbmedia.my.id",
      "x-sbgit-original-host": "unknown.example.com",
      "x-sbgit-edge-secret": SECRET,
    },
  });
  check(
    "secret benar + host tak dikenal -> 404 HTML (tidak bocor)",
    r.statusCode === 404 && r.body.includes("Site not found"),
    `status=${r.statusCode}`,
  );

  // 4. Host origin TANPA secret -> alur dashboard (bukan Pages 404).
  r = await app.inject({ method: "GET", url: "/", headers: { host: "pages-origin.sbmedia.my.id" } });
  check(
    "host origin tanpa secret -> dashboard, bukan Pages 404",
    r.statusCode === 200 && !r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 5. Host aplikasi -> dashboard.
  r = await app.inject({ method: "GET", url: "/", headers: { host: "git.sbmedia.my.id" } });
  check(
    "host aplikasi -> dashboard (200, bukan 404)",
    r.statusCode === 200 && r.body.includes("SB Git") && !r.body.includes("Site not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 6. Daftar domain repo tak ada -> 404 Repository not found.
  r = await app.inject({ method: "GET", url: "/api/v1/repos/nope/nope/settings/domains" });
  check(
    "GET settings/domains repo tak ada -> 404 Repository not found",
    r.statusCode === 404 && r.body.includes("Repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 7. Alias base /domains berperilaku sama.
  r = await app.inject({ method: "GET", url: "/api/v1/repos/nope/nope/domains" });
  check(
    "GET /domains (alias) repo tak ada -> 404 Repository not found",
    r.statusCode === 404 && r.body.includes("Repository not found"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 8. Health.
  r = await app.inject({ method: "GET", url: "/health" });
  let health: { ok?: boolean; db?: boolean } = {};
  try {
    health = JSON.parse(r.body) as { ok?: boolean; db?: boolean };
  } catch {
    /* bukan JSON */
  }
  check("GET /health -> 200 db:true", r.statusCode === 200 && health.ok === true && health.db === true, `body=${r.body}`);

  await app.close();
  await db.pool.end();
  console.log(`\nSMOKE-HTTP: ${pass} ok, ${fail} gagal`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error("SMOKE-HTTP: error:", (e as Error).message);
  process.exit(1);
});
