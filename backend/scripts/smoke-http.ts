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
 *   6. GET daftar domain repo tak ada -> 404 "repository not found:
 *      nope/nope" (pola case-insensitive; format aktual huruf kecil
 *      + suffix sejak access-fix 58934932).
 *   7. Alias base /domains berperilaku sama dengan /settings/domains.
 *   8. GET /health -> 200 { ok, db: true }.
 *   9. Matriks oracle repo privat 3x3 (Tim SB Git Lanjutan, 3a):
 *      {anon, login non-kolaborator, kolaborator} x {repo tak ada,
 *      repo privat, repo publik} pada GET repo + git/tree +
 *      git/info-refs + HEAD, plus requireRepoRole (PATCH
 *      settings/general) dan POST settings/domains. Semua sel
 *      "tak berhak baca" harus 404 (dulu 401 anon / 403 login);
 *      semua sel "berhak" tidak berubah.
 *   9a-9f. Repo ORG (Opsi 1, host-routing — lihat
 *      scripts/org-pages-fixture.ts): host `<org>-<repo>` menyajikan
 *      repo org publik (200, isi repo org), sedangkan host
 *      `<creator>-<repo>` (slug pembuat) -> 404 Site not found;
 *      repo org privat -> 404; tabrakan slug org-repo vs personal ->
 *      404 + log `[pages] ambiguous Pages slug`; custom domain repo
 *      org tetap jalan (200); repo personal tidak berubah (200).
 *
 * TIDAK menguji pendaftaran domain sungguhan (butuh token Railway /
 * Cloudflare) dan TIDAK menguji penyajian repo (butuh repo + gh-pages
 * di disk) — itu ranah uji go/no-go #1/#3.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
process.env.ALLOW_INSECURE_DEFAULTS = "true";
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

  // 9. Fixture org (Opsi 1) — setup sekali, dipakai butir 9a-9f.
  // Bila setup gagal, laporkan sebagai SATU FAIL dan lanjutkan cek lain.
  let orgFx: import("./org-pages-fixture").OrgPagesFixture | null = null;
  let orgFxError = "";
  try {
    const { setupOrgPagesFixture } = require(path.join(__dirname, "org-pages-fixture"));
    orgFx = await setupOrgPagesFixture(app, db, config);
  } catch (e) {
    orgFxError = (e as Error).message;
  }
  check("fixture org Pages siap (user/org/repo via API + gh-pages)", orgFx !== null, orgFxError);

  if (orgFx) {
    // Tangkap console.error selama cek ini untuk asersi log tabrakan.
    let orgR;
    const errLines: string[] = [];
    const origErr = console.error;
    // eslint-disable-next-line no-console
    console.error = (...a: unknown[]) => { errLines.push(a.map(String).join(" ")); origErr(...a); };
    try {
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.org}-site.pages.sbmedia.my.id` } });
      check(
        "(9a) host-routing org-slug <org>-<repo> -> 200 isi repo org",
        orgR.statusCode === 200 && orgR.body.includes(`ORG SITE ${orgFx.org}/site`),
        `status=${orgR.statusCode} body=${orgR.body.slice(0, 120)}`,
      );
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.creator}-site.pages.sbmedia.my.id` } });
      check(
        "(9b) host-routing creator-slug repo org -> 404 Site not found",
        orgR.statusCode === 404 && orgR.body.includes("Site not found"),
        `status=${orgR.statusCode} body=${orgR.body.slice(0, 120)}`,
      );
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.org}-rahasia.pages.sbmedia.my.id` } });
      check(
        "(9c) host-routing org privat -> 404 Site not found",
        orgR.statusCode === 404 && orgR.body.includes("Site not found"),
        `status=${orgR.statusCode} body=${orgR.body.slice(0, 120)}`,
      );
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.acme}-web.pages.sbmedia.my.id` } });
      check(
        "(9d) host-routing tabrakan slug org-repo vs personal -> 404 + log ambiguous",
        orgR.statusCode === 404 && orgR.body.includes("Site not found") &&
          errLines.some((l) => l.includes(`ambiguous Pages slug "${orgFx!.acme}-web"`)),
        `status=${orgR.statusCode} err=${JSON.stringify(errLines)}`,
      );
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: orgFx.customHost } });
      check(
        "(9e) host-routing custom domain repo org -> 200 isi repo org",
        orgR.statusCode === 200 && orgR.body.includes(`ORG SITE ${orgFx.org}/site`),
        `status=${orgR.statusCode} body=${orgR.body.slice(0, 120)}`,
      );
      orgR = await app.inject({ method: "GET", url: "/", headers: { host: `${orgFx.creator}-personal-site.pages.sbmedia.my.id` } });
      check(
        "(9f) host-routing repo personal tidak berubah -> 200",
        orgR.statusCode === 200 && orgR.body.includes(`PERSONAL ${orgFx.creator}/personal-site`),
        `status=${orgR.statusCode} body=${orgR.body.slice(0, 120)}`,
      );
    } finally {
      // eslint-disable-next-line no-console
      console.error = origErr;
    }
  }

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
  // Format aktual (sejak access-fix 58934932): "repository not found:
  // <owner>/<repo>" huruf kecil + suffix — cek POLA (case-insensitive),
  // bukan string kapital yang sudah kedaluwarsa (Tim SB Git Lanjutan,
  // ronde 3, item 6).
  const repoNotFound = (body: string): boolean => /repository not found/i.test(body);
  r = await app.inject({ method: "GET", url: "/api/v1/repos/nope/nope/settings/domains" });
  check(
    "GET settings/domains repo tak ada -> 404 repository not found: nope/nope",
    r.statusCode === 404 && repoNotFound(r.body) && r.body.includes("nope/nope"),
    `status=${r.statusCode} body=${r.body.slice(0, 120)}`,
  );

  // 7. Alias base /domains berperilaku sama.
  r = await app.inject({ method: "GET", url: "/api/v1/repos/nope/nope/domains" });
  check(
    "GET /domains (alias) repo tak ada -> 404 repository not found: nope/nope",
    r.statusCode === 404 && repoNotFound(r.body) && r.body.includes("nope/nope"),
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

  // 9. Matriks oracle repo privat 3x3 (Tim SB Git Lanjutan, 3a).
  // Fixture: owner + repo privat + repo publik (init README supaya
  // tree/info-refs punya isi), user luar (bukan kolaborator), dan
  // kolaborator Read pada repo privat. Username disufiks waktu supaya
  // skrip bisa diulang tanpa bentrok; baris fixture dihapus best-effort
  // di akhir (direktori bare repo di disk dibiarkan — kecil, orfan).
  const suf = Date.now().toString(36);
  const ownerName = `o${suf}`;
  const luarName = `l${suf}`;
  const kolabName = `k${suf}`;
  async function signup(username: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/signup",
      payload: { username, email: `${username}@smoke3a.example`, password: "smoke3a-password-123" },
    });
    const body = JSON.parse(res.body) as { token?: string };
    if (res.statusCode !== 200 || !body.token) throw new Error(`signup ${username} gagal: ${res.statusCode} ${res.body.slice(0, 120)}`);
    return body.token;
  }
  async function mkRepo(token: string, name: string, visibility: string): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/repos",
      headers: { authorization: `Bearer ${token}` },
      payload: { name, description: "smoke 3a", visibility, init_readme: true },
    });
    if (res.statusCode !== 201) throw new Error(`create repo ${name} gagal: ${res.statusCode} ${res.body.slice(0, 120)}`);
  }
  const ownerTok = await signup(ownerName);
  const luarTok = await signup(luarName);
  const kolabTok = await signup(kolabName);
  await mkRepo(ownerTok, "privat3a", "private");
  await mkRepo(ownerTok, "publik3a", "public");
  r = await app.inject({
    method: "POST",
    url: `/api/v1/repos/${ownerName}/privat3a/settings/collaborators`,
    headers: { authorization: `Bearer ${ownerTok}` },
    payload: { username: kolabName, role: "Read" },
  });
  check("fixture: kolaborator Read ditambahkan ke repo privat", r.statusCode === 200, `status=${r.statusCode} body=${r.body.slice(0, 120)}`);

  const tok = (t?: string) => (t ? { authorization: `Bearer ${t}` } : {});
  const getRepo = (owner: string, repo: string, t?: string) =>
    app.inject({ method: "GET", url: `/api/v1/repos/${owner}/${repo}`, headers: tok(t) });
  // GET /api/v1/repos/:owner/:repo — matriks 3x3.
  const matrix: Array<[string, string, string, string | undefined, number]> = [
    ["anon x repo tak ada -> 404", ownerName, "tidak-ada-3a", undefined, 404],
    ["anon x repo privat -> 404 (dulu 401)", ownerName, "privat3a", undefined, 404],
    ["anon x repo publik -> 200", ownerName, "publik3a", undefined, 200],
    ["luar x repo tak ada -> 404", ownerName, "tidak-ada-3a", luarTok, 404],
    ["luar x repo privat -> 404 (dulu 403)", ownerName, "privat3a", luarTok, 404],
    ["luar x repo publik -> 200", ownerName, "publik3a", luarTok, 200],
    ["kolab x repo privat -> 200", ownerName, "privat3a", kolabTok, 200],
    ["kolab x repo publik -> 200", ownerName, "publik3a", kolabTok, 200],
    ["owner x repo privat -> 200", ownerName, "privat3a", ownerTok, 200],
  ];
  for (const [name, owner, repo, t, want] of matrix) {
    const res = await getRepo(owner, repo, t);
    check(`matriks GET repo: ${name}`, res.statusCode === want, `status=${res.statusCode} body=${res.body.slice(0, 100)}`);
  }
  // git/tree + info-refs + HEAD pada repo privat.
  const tree = (t?: string) =>
    app.inject({ method: "GET", url: `/api/v1/repos/${ownerName}/privat3a/git/tree?ref=main`, headers: tok(t) });
  r = await tree();
  check("matriks git/tree privat anon -> 404 (dulu 401)", r.statusCode === 404, `status=${r.statusCode}`);
  r = await tree(luarTok);
  check("matriks git/tree privat luar -> 404 (dulu 403)", r.statusCode === 404, `status=${r.statusCode}`);
  r = await tree(kolabTok);
  check("matriks git/tree privat kolab -> 200", r.statusCode === 200, `status=${r.statusCode}`);
  const infoRefs = (t?: string) =>
    app.inject({ method: "GET", url: `/${ownerName}/privat3a.git/info/refs?service=git-upload-pack`, headers: tok(t) });
  r = await infoRefs();
  check(
    "matriks info-refs privat anon -> 404 tanpa WWW-Authenticate (dulu 401)",
    r.statusCode === 404 && !r.headers["www-authenticate"],
    `status=${r.statusCode} www-authenticate=${r.headers["www-authenticate"]}`,
  );
  r = await infoRefs(luarTok);
  check("matriks info-refs privat luar -> 404 (dulu 403)", r.statusCode === 404, `status=${r.statusCode}`);
  r = await infoRefs(kolabTok);
  check("matriks info-refs privat kolab -> 200", r.statusCode === 200, `status=${r.statusCode}`);
  r = await app.inject({ method: "GET", url: `/${ownerName}/publik3a.git/info/refs?service=git-upload-pack` });
  check("matriks info-refs publik anon -> 200", r.statusCode === 200, `status=${r.statusCode}`);
  r = await app.inject({ method: "GET", url: `/${ownerName}/privat3a.git/HEAD` });
  check("matriks HEAD privat anon -> 404 (dulu 401)", r.statusCode === 404, `status=${r.statusCode}`);
  // requireRepoRole (PATCH settings/general): privat luar -> 404 (dulu
  // 403); publik luar -> 403 tetap (keberadaan repo publik sah diketahui).
  const patchGeneral = (repo: string, t: string) =>
    app.inject({ method: "PATCH", url: `/api/v1/repos/${ownerName}/${repo}/settings/general`, headers: tok(t), payload: {} });
  r = await patchGeneral("privat3a", luarTok);
  check("matriks PATCH settings/general privat luar -> 404 (dulu 403)", r.statusCode === 404, `status=${r.statusCode}`);
  r = await patchGeneral("publik3a", luarTok);
  check("matriks PATCH settings/general publik luar -> 403 (tetap)", r.statusCode === 403, `status=${r.statusCode}`);
  // POST settings/domains (hostname tak valid -> 400 bila lolos cek akses,
  // jadi 400 membuktikan akses lolos; 404/403 membuktikan ditolak di gerbang):
  // privat luar -> 404 (dulu 403); publik luar -> 403 tetap.
  const postDomain = (repo: string, t: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/repos/${ownerName}/${repo}/settings/domains`,
      headers: tok(t),
      payload: { hostname: "not a host!!" },
    });
  r = await postDomain("privat3a", luarTok);
  check("matriks POST settings/domains privat luar -> 404 (dulu 403)", r.statusCode === 404, `status=${r.statusCode}`);
  r = await postDomain("publik3a", luarTok);
  check("matriks POST settings/domains publik luar -> 403 (tetap)", r.statusCode === 403, `status=${r.statusCode}`);

  // Bersihkan fixture 3a (best-effort; gagal hapus tidak menggagalkan smoke).
  try {
    await db.pool.query("DELETE FROM repos WHERE owner_id=(SELECT id FROM users WHERE username=$1)", [ownerName]);
    await db.pool.query("DELETE FROM users WHERE username IN ($1,$2,$3)", [ownerName, luarName, kolabName]);
  } catch { /* abaikan */ }

  // Bersihkan fixture org 3c (best effort) sebelum ringkasan.
  if (orgFx) {
    try {
      const { cleanupOrgPagesFixture } = require(path.join(__dirname, "org-pages-fixture"));
      await cleanupOrgPagesFixture(db, orgFx);
    } catch (e) {
      console.log(`  (cleanup fixture org gagal, abaikan: ${(e as Error).message})`);
    }
  }

  await app.close();
  await db.pool.end();
  console.log(`\nSMOKE-HTTP: ${pass} ok, ${fail} gagal`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error("SMOKE-HTTP: error:", (e as Error).message);
  process.exit(1);
});
