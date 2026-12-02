/**
 * Fixture Pages repo org (Opsi 1, resolvePagesRepo cabang org) — dipakai
 * bersama oleh smoke-pages-service.ts dan smoke-http.ts.
 *
 * Cara kerja (sama seperti test-e2e.sh, tapi lewat app.inject + git CLI):
 *   1. Signup user pembuat org + user `acme` lewat API aplikasi penuh.
 *   2. Buat org + repo org lewat POST /api/v1/orgs dan
 *      POST /api/v1/orgs/:slug/repos (bukan SQL langsung — menguji
 *      jalur API yang sama dengan pemakaian nyata).
 *   3. Publish cabang gh-pages ke bare repo di disk dengan git CLI
 *      (clone path file -> orphan gh-pages -> push). Push HTTP tidak
 *      dipakai di sini: smoke berjalan lewat app.inject tanpa listen.
 *
 * Isi fixture (sufiks unik per run supaya rerun tidak tabrakan):
 *   - org `<ORG>` (slug `sb-orgtest-<sfx>`), pembuat `<CREATOR>`:
 *     repo publik `site` (gh-pages, marker ORG SITE), repo privat
 *     `rahasia` (tanpa konten — resolve harus 404 apa pun isinya).
 *   - repo personal publik `<CREATOR>/personal-site` (gh-pages,
 *     marker PERSONAL) — regresi: routing personal tidak berubah.
 *   - user `acme-<sfx>` + repo personal publik `web`, DAN org
 *     `acme-<sfx>` + repo org publik `web`: keduanya menghasilkan
 *     slug Pages yang sama (`acme-<sfx>-web`) — tabrakan lintas
 *     cabang, resolve harus 404 + log `[pages] ambiguous Pages slug`.
 *     Sejak pemisahan path disk (Tim SB Git Lanjutan, ronde 3, item
 *     4) keduanya TIDAK LAGI berbagi direktori: personal di
 *     `<reposDir>/acme-<sfx>/web.git`, org di
 *     `<reposDir>/orgs/acme-<sfx>/web.git`; gh-pages dipublish ke
 *     masing-masing path (sebelumnya satu path dipakai bersama).
 *   - baris custom_domains `orgsite-<sfx>.example.test` status aktif
 *     (provider cloudflare) menunjuk repo org `site` — custom domain
 *     repo org tetap jalan (cabang custom-domain tidak berubah).
 *
 * Prasyarat: Postgres lokal dengan migrasi 006 diterapkan (tabel
 * custom_domains + orgs), dan REPOS_DIR bisa ditulis (default
 * backend/../data/repos). cleanupOrgPagesFixture() menghapus semua
 * baris + direktori disk fixture (best effort) — panggil selalu,
 * termasuk saat cek gagal, supaya rerun tetap bersih.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { execFileSync } = require("child_process");

export type OrgPagesFixture = {
  suffix: string;
  creator: string;
  org: string;
  acme: string;
  orgRepoId: string;
  customHost: string;
  reposDir: string;
};

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
}

/** Publish index.html bermarker ke cabang gh-pages bare repo di disk. */
export function publishGhPages(barePath: string, marker: string): void {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-org-fixture-"));
  try {
    git(["clone", "-q", barePath, `${work}/w`], work);
    const w = `${work}/w`;
    git(["config", "user.name", "org-fixture"], w);
    git(["config", "user.email", "org-fixture@example.com"], w);
    git(["checkout", "--orphan", "gh-pages"], w);
    try { git(["rm", "-rf", "."], w); } catch { /* clone kosong: tidak ada file */ }
    fs.writeFileSync(path.join(w, "index.html"), `<h1>${marker}</h1>\n`);
    git(["add", "index.html"], w);
    git(["commit", "-qm", "Publish Pages"], w);
    git(["push", "-q", "origin", "gh-pages"], w);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export async function setupOrgPagesFixture(
  fullApp: { inject: (opts: unknown) => Promise<{ statusCode: number; body: string }> },
  db: { pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> } },
  config: { reposDir: string },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<OrgPagesFixture> {
  const suffix = "x" + Date.now().toString(36);
  const creator = `orgcreator-${suffix}`;
  const org = `sb-orgtest-${suffix}`;
  const acme = `acme-${suffix}`;
  const customHost = `orgsite-${suffix}.example.test`;
  const reposDir = config.reposDir as string;

  const parse = (r: { body: string }): Record<string, any> => {
    try { return JSON.parse(r.body) as Record<string, any>; } catch { return {}; }
  };
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  const post = (url: string, token: string | null, payload: Record<string, unknown>) =>
    fullApp.inject({
      method: "POST",
      url,
      headers: { ...(token ? auth(token) : {}), "content-type": "application/json" },
      payload: JSON.stringify(payload),
    } as never);

  const fail = (step: string, r: { statusCode: number; body: string }): Error =>
    new Error(`fixture org Pages gagal di ${step}: HTTP ${r.statusCode} ${r.body.slice(0, 200)}`);

  let r = await post("/api/v1/auth/signup", null, { username: creator, email: `${creator}@example.com`, password: "org-fixture-password-123" });
  if (r.statusCode !== 200) throw fail("signup pembuat org", r);
  const creatorToken = parse(r).token as string;
  r = await post("/api/v1/orgs", creatorToken, { slug: org, name: "SB Org Test" });
  if (r.statusCode !== 200) throw fail("buat org", r);
  r = await post(`/api/v1/orgs/${org}/repos`, creatorToken, { name: "site", visibility: "public" });
  if (r.statusCode !== 200) throw fail("buat repo org site", r);
  const orgRepoId = (parse(r).repo as { id: string } | undefined)?.id;
  if (!orgRepoId) throw new Error("fixture org Pages gagal: repo org site tidak mengembalikan id");
  r = await post(`/api/v1/orgs/${org}/repos`, creatorToken, { name: "rahasia", visibility: "private" });
  if (r.statusCode !== 200) throw fail("buat repo org rahasia", r);
  r = await post("/api/v1/repos", creatorToken, { name: "personal-site", visibility: "public" });
  if (r.statusCode !== 201) throw fail("buat repo personal", r);
  r = await post("/api/v1/auth/signup", null, { username: acme, email: `${acme}@example.com`, password: "org-fixture-password-123" });
  if (r.statusCode !== 200) throw fail("signup acme", r);
  const acmeToken = parse(r).token as string;
  r = await post("/api/v1/repos", acmeToken, { name: "web", visibility: "public" });
  if (r.statusCode !== 201) throw fail("buat repo personal acme/web", r);
  r = await post("/api/v1/orgs", creatorToken, { slug: acme, name: "Acme Org" });
  if (r.statusCode !== 200) throw fail("buat org acme", r);
  r = await post(`/api/v1/orgs/${acme}/repos`, creatorToken, { name: "web", visibility: "public" });
  if (r.statusCode !== 200) throw fail("buat repo org acme/web", r);

  // Repo org di bawah orgs/ (skema item 4, ronde 3); repo personal
  // tetap di path lama. Keduanya dipublish terpisah — sebelumnya satu
  // path dipakai bersama karena layout disk bertabrakan.
  publishGhPages(path.join(reposDir, "orgs", org, "site.git"), `ORG SITE ${org}/site`);
  publishGhPages(path.join(reposDir, creator, "personal-site.git"), `PERSONAL ${creator}/personal-site`);
  publishGhPages(path.join(reposDir, acme, "web.git"), `PERSONAL ${acme}/web`);
  publishGhPages(path.join(reposDir, "orgs", acme, "web.git"), `ORG ${acme}/web`);

  const creatorRow = await db.pool.query("SELECT id FROM users WHERE username=$1", [creator]);
  await db.pool.query(
    "INSERT INTO custom_domains (repo_id, owner_id, hostname, kind, provider, status, created_by) VALUES ($1,$2,$3,'custom','cloudflare','aktif',$2) ON CONFLICT DO NOTHING",
    [orgRepoId, creatorRow.rows[0].id, customHost],
  );

  return { suffix, creator, org, acme, orgRepoId, customHost, reposDir };
}

export async function cleanupOrgPagesFixture(
  db: { pool: { query: (sql: string, params?: unknown[]) => Promise<unknown> } },
  f: OrgPagesFixture,
): Promise<void> {
  // Hapus user -> CASCADE menghapus repo (owner_id), org_members, dan
  // custom_domains; org tinggal tanpa pemilik lalu dihapus eksplisit.
  await db.pool.query("DELETE FROM users WHERE username=$1 OR username=$2", [f.creator, f.acme]);
  await db.pool.query("DELETE FROM orgs WHERE slug=$1 OR slug=$2", [f.org, f.acme]);
  for (const dir of [f.org, f.creator, f.acme]) {
    fs.rmSync(path.join(f.reposDir, dir), { recursive: true, force: true });
  }
  // Repo org hidup di bawah orgs/ (skema item 4, ronde 3).
  for (const dir of [f.org, f.acme]) {
    fs.rmSync(path.join(f.reposDir, "orgs", dir), { recursive: true, force: true });
  }
}
