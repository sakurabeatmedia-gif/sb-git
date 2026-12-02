/**
 * SB Git — domains/host.ts
 *
 * Satu-satunya logika penentu hostname efektif + resolve repo Pages.
 * Diadaptasi dari draf host-routing.md §3 dengan DUA perbaikan keamanan /
 * integrasi yang ditemukan saat verifikasi statis terhadap HEAD 5541988
 * (lihat staging README, "Penyimpangan dari draf"):
 *
 * D1 — JANGAN pakai `req.hostname` dan JANGAN percaya `X-Forwarded-Host`.
 *      SB Git menjalankan Fastify dengan `trustProxy: true` (index.ts),
 *      dan dokumentasi Fastify menyatakan `request.hostname` diturunkan
 *      dari header `X-Forwarded-Host` bila trustProxy aktif. Lebih
 *      penting lagi, edge publik Railway MENIMPA `X-Forwarded-Host`
 *      (diisi host asli) pada SETIAP request — didokumentasikan di
 *      Railway Central Station — jadi Worker Cloudflare TIDAK BISA
 *      menyampaikan hostname asli lewat header itu: nilainya diganti
 *      `pages-origin.sbmedia.my.id` sebelum sampai ke aplikasi.
 *      Karena itu hostname asli edge disampaikan lewat header KUSTOM
 *      `X-SbGit-Original-Host` (Railway hanya menimpa 4 header standar
 *      dan tidak menyentuh header kustom), dan hanya dipakai bila
 *      `X-SbGit-Edge-Secret` cocok. Hostname dasar SELALU dibaca dari
 *      header `Host` mentah (`req.headers.host`).
 * D4 — Slug Pages `<owner>-<repo>` ambigu bila owner/repo mengandung
 *      strip (mis. owner `fikri-sbmedia` + repo `sbmedia-website` vs
 *      owner `fikri-sbmedia-sbmedia` + repo `website`). Draf memakai
 *      `lastIndexOf("-")` — untuk repo flagship itu menghasilkan
 *      pasangan yang salah dan Pages wildcard 404. `resolvePagesRepo`
 *      di sini mencocokkan slug SECARA PERSIS di SQL
 *      (`username || '-' || name`), satu query, tanpa tebak-tebakan
 *      posisi strip. Bila dua repo menghasilkan slug yang sama persis
 *      (tabrakan), kembalikan null + log error — jangan sajikan salah
 *      satu secara acak. `parsePagesSubdomain` (dulu helper murni
 *      berbasis `lastIndexOf("-")`) SUDAH DIHAPUS: slug tidak bisa
 *      dipecah kembali menjadi owner/repo — pemecahannya ambigu bila
 *      owner/repo mengandung strip (mis. owner `fikri-sbmedia` +
 *      repo `sbmedia-website` vs owner `fikri-sbmedia-sbmedia` +
 *      repo `website` menghasilkan slug yang sama
 *      `fikri-sbmedia-sbmedia-website`). Siapa pun yang butuh
 *      owner/repo harus memakai data eksplisit dari objek repo hasil
 *      `resolvePagesRepo` / `getRepoById` (`owner_username` + `name`),
 *      bukan menebak dari slug.
 * D4a — Repo ORG (Opsi 1, 2026-12-02): format kanonis repo org adalah
 *      `<org>-<repo>` (slug org, BUKAN username pembuatnya). Cabang
 *      personal `resolvePagesRepo` difilter `r.org_id IS NULL`
 *      sehingga repo org TIDAK PERNAH lagi tersaji lewat slug
 *      pembuat (`<creator>-<repo>` -> 404); cabang org baru JOIN
 *      `orgs` dan memakai `o.slug` sebagai owner_username (konsisten
 *      dengan getRepoById / COALESCE(o.slug, u.username), jadi path
 *      disk Pages repo org baru `data/repos/orgs/<org-slug>/<repo>.git`
 *      (repo org lama masih `data/repos/<org-slug>/<repo>.git` —
 *      fallback di repoDiskPath). Aturan
 *      tabrakan D4 kini mencakup tabrakan LINTAS cabang: bila slug
 *      yang sama cocok di kedua cabang (mis. user `acme` + repo
 *      `web` vs org `acme` + repo `web`), total baris > 1 -> null +
 *      log error, jangan sajikan satu pun.
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import { pool } from "../db";
import { config } from "../env";
import { getRepoById, type DbRepo } from "../util";

function firstHeaderValue(v: string | string[] | undefined): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

/**
 * Host mentah dari header `Host` (tanpa port), lowercase.
 * Sengaja TIDAK memakai `req.hostname` (lihat D1 di atas).
 */
export function rawHost(req: FastifyRequest): string {
  const h = firstHeaderValue(req.headers.host);
  if (h && h.length > 0) return h.toLowerCase().split(":")[0];
  const authority = firstHeaderValue(
    (req.headers as Record<string, string | string[] | undefined>)[":authority"],
  );
  if (authority) return authority.toLowerCase().split(":")[0];
  return "";
}

/**
 * Hostname efektif untuk request ini.
 * Prioritas:
 *  1. X-SbGit-Original-Host — HANYA bila X-SbGit-Edge-Secret cocok dengan
 *     config.edgeSecret (dan edgeSecret tidak kosong).
 *  2. Host mentah (header Host, tanpa port).
 * Tanpa secret yang cocok, X-SbGit-Original-Host DIABAIKAN SEPENUHNYA.
 * X-Forwarded-Host TIDAK PERNAH dibaca (Railway menimpanya; lihat D1).
 */
export function effectiveHostname(req: FastifyRequest): string {
  const secret = firstHeaderValue(req.headers["x-sbgit-edge-secret"]);
  const forwarded = firstHeaderValue(req.headers["x-sbgit-original-host"]);
  if (
    config.edgeSecret &&
    typeof secret === "string" &&
    secret.length > 0 &&
    secret === config.edgeSecret &&
    typeof forwarded === "string" &&
    forwarded.length > 0
  ) {
    return forwarded.toLowerCase().split(":")[0].split(",")[0].trim();
  }
  return rawHost(req);
}

/** true bila hostname ini adalah host aplikasi / origin, bukan Pages. */
export function isAppHost(hostname: string): boolean {
  return (
    hostname === config.publicUrlHost ||
    // Host live kanonis selalu aplikasi, apa pun PUBLIC_URL lokal
    // (mis. 127.0.0.1 saat dev) — tanpanya request ke git.sbmedia.my.id
    // bisa salah dikira Pages.
    hostname === "git.sbmedia.my.id" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === config.pagesOriginHost ||
    hostname === ""
  );
}

/**
 * Resolve hostname efektif -> repo Pages.
 * Urutan: (1) subdomain Pages jalur A — dicocokkan persis sebagai slug
 * di SQL (lihat D4), hanya repo publik; (2) custom_domains
 * status='aktif'. Mengembalikan null bila hostname bukan Pages / tidak
 * aktif. Repo privat TIDAK PERNAH dilayani lewat hostname (konsisten
 * dengan canReadRepoAsync di route Pages: request anonim dari subdomain
 * publik tidak membawa sesi).
 * Jalur A, dua cabang (lihat D4a): repo personal dicocokkan sebagai
 * `<username>-<repo>` dengan filter `r.org_id IS NULL` — repo org
 * TIDAK tersaji lewat slug pembuatnya; repo org dicocokkan sebagai
 * `<org-slug>-<repo>` lewat JOIN orgs (owner_username = o.slug).
 * Bila kedua cabang bersama-sama cocok > 1 baris (tabrakan lintas
 * cabang), kembalikan null + log error, jangan sajikan satu pun.
 */
export async function resolvePagesRepo(hostname: string): Promise<DbRepo | null> {
  const suffix = `.${config.pagesSuffix}`;
  if (hostname.endsWith(suffix)) {
    const slug = hostname.slice(0, -suffix.length).toLowerCase();
    if (slug && !slug.includes(".")) {
      // Cabang personal: org_id IS NULL — repo org tidak pernah
      // tersaji lewat slug pembuat (owner_id repo org adalah user
      // yang membuatnya, bukan org). Lihat D4a.
      const personal = await pool.query<DbRepo>(
        `SELECT r.*, u.username AS owner_username FROM repos r
         JOIN users u ON u.id = r.owner_id
         WHERE r.org_id IS NULL AND LOWER(u.username || '-' || r.name) = $1 AND r.visibility = 'public'`,
        [slug],
      );
      // Cabang org: format kanonis <org>-<repo>; o.slug sebagai
      // owner_username agar konsisten dengan getRepoById.
      const org = await pool.query<DbRepo>(
        `SELECT r.*, o.slug AS owner_username FROM repos r
         JOIN orgs o ON o.id = r.org_id
         WHERE LOWER(o.slug || '-' || r.name) = $1 AND r.visibility = 'public'`,
        [slug],
      );
      const rows = [...personal.rows, ...org.rows];
      if (rows.length > 1) {
        // eslint-disable-next-line no-console
        console.error(`[pages] ambiguous Pages slug "${slug}" matches ${rows.length} repos; refusing to serve any`);
        return null;
      }
      if (rows.length === 1) return rows[0];
      return null;
    }
    return null;
  }
  const r = await pool.query<{ repo_id: string }>(
    "SELECT repo_id FROM custom_domains WHERE hostname=$1 AND status='aktif'",
    [hostname],
  );
  if (!r.rows.length) return null;
  return getRepoById(r.rows[0].repo_id);
}

/** Halaman 404 bermerek SB Git untuk hostname yang tidak dikenal / tidak aktif. */
const HTML_ESCAPES: Record<string, string> = {
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
};

export function siteNotFoundHtml(hostname: string): string {
  const safe = hostname.replace(/[<>&"']/g, (c) => HTML_ESCAPES[c] || c);
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Site not found — SB Git Pages</title></head><body style="font-family:system-ui,sans-serif;max-width:640px;margin:4rem auto;padding:0 1rem;color:#24292f"><h1>Site not found</h1><p>Domain <code>${safe}</code> belum terhubung ke situs SB Git Pages, atau situsnya belum aktif. Periksa pengaturan domain di repo SB Git Anda.</p><p><a href="https://${config.publicUrlHost || "git.sbmedia.my.id"}">Kembali ke SB Git</a></p></body></html>`;
}

/**
 * Layani satu request Pages-by-hostname dari catch-all dashboard
 * (index.ts). Dipakai HANYA untuk hostname non-aplikasi; hostname
 * aplikasi ditangani alur dashboard biasa. Mengembalikan true bila
 * request ini sudah dijawab di sini (repo ketemu -> dilayani, atau
 * tidak ketemu -> 404 HTML), false bila ini hostname aplikasi sehingga
 * pemanggil harus lanjut ke alur dashboard biasa. Dipisah supaya
 * registerHttpsRoutes (yang tidak punya catch-all dashboard) bisa
 * memakai logika yang sama.
 */
export async function handlePagesByHostname(
  req: FastifyRequest,
  reply: FastifyReply,
  servePagesRepo: (req: FastifyRequest, reply: FastifyReply, repo: DbRepo) => Promise<void>,
): Promise<boolean> {
  // Trafik edge (Cloudflare Worker) SELALU membawa X-SbGit-Original-Host +
  // X-SbGit-Edge-Secret yang cocok. Request yang membawa X-SbGit-Original-Host
  // TANPA secret yang cocok adalah spoof/probe ke origin — jawab 404
  // (fail-closed), jangan jatuh ke dashboard: hostname efektifnya tidak
  // bisa dipercaya. Request langsung tanpa header itu tidak kena
  // aturan ini (test 4: Host origin -> dashboard biasa).
  // Aturan ini HANYA aktif bila edgeSecret dikonfigurasi: bila secret
  // kosong (jalur B nonaktif), header kustom diabaikan seperti
  // sebelumnya. X-Forwarded-Host tidak pernah diperiksa di sini —
  // Railway menimpanya di setiap request (lihat D1).
  const forwarded = firstHeaderValue(req.headers["x-sbgit-original-host"]);
  const secret = firstHeaderValue(req.headers["x-sbgit-edge-secret"]);
  const edgeOk =
    !!config.edgeSecret && typeof secret === "string" && secret.length > 0 && secret === config.edgeSecret;
  if (forwarded && forwarded.length > 0 && config.edgeSecret && !edgeOk) {
    reply
      .code(404)
      .type("text/html; charset=utf-8")
      .send(siteNotFoundHtml(rawHost(req)));
    return true;
  }
  const hostname = effectiveHostname(req);
  if (isAppHost(hostname)) return false;
  const repo = await resolvePagesRepo(hostname);
  if (!repo) {
    reply
      .code(404)
      .type("text/html; charset=utf-8")
      .send(siteNotFoundHtml(hostname));
    return true;
  }
  await servePagesRepo(req, reply, repo);
  return true;
}
