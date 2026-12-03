/**
 * SB Git — routes/domains.ts
 *
 * Route Fastify untuk domain custom per repo (UI: repo -> Settings ->
 * Domains). Mengikuti pola route yang sudah ada di backend:
 * - Auth: requireAuth + canWriteRepo dari ../util (pemilik repo / admin /
 *   collaborator role Write+). Baca (GET) cukup canReadRepoAsync.
 * - Error: reply.code(4xx).send({ error }) — sama seperti routes/repos.ts.
 * - Audit: audit() dari ../util untuk tambah/hapus domain.
 * - DB: pool dari ../db, parameter $1..$n (tidak ada string SQL mentah
 *   dari input user).
 *
 * Diadaptasi dari draf ~/workspace/sb-git-domains-draft/domains-routes.ts
 * dengan TIGA perbaikan integrasi yang ditemukan saat verifikasi statis
 * terhadap HEAD 5541988 (lihat staging README, "Penyimpangan dari draf"):
 *
 * D3a — Dashboard yang sudah live (RepoSettings.tsx, commit 5541988)
 *       memanggil `/api/v1/repos/:owner/:repo/settings/domains` (bukan
 *       `/domains`), mengirim body `{domain}` (bukan `{hostname}`),
 *       menghapus via `DELETE .../domains/:hostname` (bukan UUID), dan
 *       membaca respons `{domain: string, status, verification}`.
 *       Route ini didaftarkan di KEDUA base (settings + draft) dan
 *       menerima kedua bentuk body/parameter.
 * D3b — Status DB berbahasa Indonesia (`aktif`, `menunggu_sertifikat`,
 *       `belum_terverifikasi`, `gagal`) TIDAK dikenal
 *       `normalizeDomainStatus` dashboard — semuanya akan jatuh ke
 *       label default "Belum terverifikasi" (domain aktif pun akan
 *       terlihat belum aktif, alasan gagal tidak pernah tampil).
 *       `domainJson` di sini menerjemahkan ke kosakata dashboard
 *       (`active` / `waiting_certificate` / `unverified` / `failed` /
 *       `pending`) dan menyertakan `status_db` mentah + `reason`.
 * D3c — `GET /settings/pages` (fallback daftar domain dashboard)
 *       BELUM ADA di backend HEAD 5541988 (settings.ts tidak punya
 *       route `/pages`); itu urusan worker settings, bukan file ini.
 *       Endpoint daftar khusus di sini adalah sumber utama dashboard.
 *
 * PEMILIHAN PROVIDER OTOMATIS (riset §7.3–§7.4):
 * - Apex (mis. sbmedia.my.id, toko-x.com) -> jalur C (API Railway).
 *   Alasan: apex TIDAK didukung penuh Cloudflare for SaaS di paket
 *   non-Enterprise (Apex Proxying = Enterprise); apex butuh CNAME
 *   flattening/ALIAS di DNS user.
 * - Non-apex (www.toko-x.com, blog.toko-x.com, ...) -> jalur B
 *   (Cloudflare for SaaS). Alasan: satu-satunya jalur tanpa batas 20.
 * - Jalur C DINONAKTIFKAN OTOMATIS bila slot Railway tersisa <= 5
 *   (riset §7.5): semua domain baru (termasuk apex) ditolak dengan
 *   pesan jelas + arahan pakai www + redirect apex->www. Pengecualian
 *   HANYA domain platform sendiri (sbmedia.my.id / www.sbmedia.my.id)
 *   yang tetap boleh memakai slot terakhir — itu keputusan operator,
 *   bukan user biasa.
 */
import { domainToASCII } from "url";
import * as psl from "psl";
import type { FastifyInstance } from "fastify";
import { pool } from "../db";
import {
  audit,
  canReadRepoAsync,
  canWriteRepo,
  errMessage,
  getRepo,
  requireAuth,
  type DbRepo,
} from "../util";
import { requireRepoRoleOr404 } from "../collab-shared";
import * as railway from "../domains/railway";
import * as cloudflare from "../domains/cloudflare";
import { resolvePagesRepo } from "../domains/host";
import { getDomainSyncStatus } from "../domains/domain-sync";
import { getPagesSettings } from "../pages-settings";

/* ------------------------------------------------------------------ */
/* Konfigurasi (env server-side; nilai default = instalasi SB Git)     */
/* ------------------------------------------------------------------ */

const PAGES_SUFFIX = (process.env.SB_GIT_PAGES_SUFFIX || "pages.sbmedia.my.id").toLowerCase();
const APP_HOST = (process.env.SB_GIT_APP_HOST || "git.sbmedia.my.id").toLowerCase();
/** Batas domain custom per service Railway: Pro 20, Hobby 2 (riset §2).
 *  GAP-8 (audit domain 2026-12-03): angka ini BELUM dikonfirmasi untuk
 *  proyek gleaming-reprieve — default 20 mengasumsikan Pro. Bila proyek
 *  masih Hobby, set RAILWAY_DOMAIN_LIMIT=2 di env service aplikasi.
 *  `railway_domain_limit_source` ("env" vs "default") diekspos di
 *  respons daftar + /usage supaya operator tahu angka ini dari mana,
 *  dan startDomainSync() memperingatkan di log bila env belum diset. */
const RAILWAY_DOMAIN_LIMIT = Number(process.env.RAILWAY_DOMAIN_LIMIT || 20);
const RAILWAY_DOMAIN_LIMIT_SOURCE: "env" | "default" =
  process.env.RAILWAY_DOMAIN_LIMIT ? "env" : "default";
/** GAP-10: batas domain custom per repo (pagar kuota provider). */
const MAX_DOMAINS_PER_REPO = Number(process.env.SB_GIT_MAX_DOMAINS_PER_REPO || 5);
/** GAP-10: rate limit pendaftaran domain (per repo, per jam). */
const DOMAIN_POSTS_PER_HOUR = Number(process.env.SB_GIT_DOMAIN_POSTS_PER_HOUR || 10);
/** Alarm riset §7.5: slot tersisa <= ini -> jalur C dinonaktifkan. */
const RAILWAY_SLOT_ALARM = 5;
/** Domain platform yang pengecualiannya didokumentasikan (riset §7.4). */
const PLATFORM_DOMAINS = new Set(
  (process.env.SB_GIT_PLATFORM_DOMAINS || "sbmedia.my.id,www.sbmedia.my.id")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean),
);

/** Dua base path: yang dipakai dashboard live + alias draf. */
const BASES = [
  "/api/v1/repos/:owner/:repo/settings/domains",
  "/api/v1/repos/:owner/:repo/domains",
];

/* ------------------------------------------------------------------ */
/* Normalisasi + validasi hostname                                     */
/* ------------------------------------------------------------------ */

/**
 * Normalisasi hostname input user: trim, lowercase, punycode (IDN ->
 * xn--...). Mengembalikan null bila tidak valid.
 * Ditolak: kosong, >253 karakter, label >63 karakter, diawali/diakhiri
 * strip atau titik, karakter di luar [a-z0-9-.] setelah punycode,
 * alamat IP, hostname platform (pages/app), dan wildcard "*".
 */
export function normalizeHostname(input: string): string | null {
  let h = (input || "").trim().toLowerCase();
  if (!h || h.length > 253) return null;
  if (h.startsWith("*.") || h.includes("*")) return null; // wildcard bukan domain user
  if (h.startsWith(".") || h.endsWith(".") || h.startsWith("-")) return null;
  // Karakter URL (path/query/fragment/port/userinfo) ditolak SEBELUM
  // domainToASCII: parser WHATWG diam-diam memotong "toko-x.com/path"
  // menjadi "toko-x.com" — input seperti itu harus ditolak, bukan dipotong.
  if (/[/:?#@\s]/.test(h)) return null;
  try {
    h = domainToASCII(h);
  } catch {
    return null;
  }
  if (!h || h.length > 253) return null;
  const labels = h.split(".");
  if (labels.length < 2) return null; // butuh minimal satu titik (domain.tld)
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  // Alamat IP bukan hostname.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null;
  // Hostname platform dicadangkan (jalur A / aplikasi utama).
  if (h === PAGES_SUFFIX || h.endsWith(`.${PAGES_SUFFIX}`)) return null;
  if (h === APP_HOST) return null;
  if (h === "localhost") return null;
  return h;
}

/**
 * true bila hostname adalah apex (tanpa subdomain) dari domain terdaftarnya.
 * GAP-9 (audit domain 2026-12-03): daftar suffix hardcode diganti Public
 * Suffix List lewat pustaka `psl` — hostname dihitung apex bila sama
 * dengan domain terdaftarnya (mis. sbmedia.my.id, toko.web.id,
 * toko-x.com). Bila PSL tidak mengenali hostname (parse gagal), jawab
 * false: hostname diperlakukan sebagai non-apex (jalur B) dan Railway
 * tidak dipakai — arah yang aman, seperti sebelumnya.
 */
export function isApex(hostname: string): boolean {
  const parsed = psl.parse(hostname);
  if ("error" in parsed) return false;
  if (!parsed.domain) return false;
  return parsed.domain === hostname;
}

/* ------------------------------------------------------------------ */
/* Bentuk respons (kompatibel dashboard live)                          */
/* ------------------------------------------------------------------ */

/** Status DB (Indonesia) -> kosakata status dashboard (RepoSettings.tsx). */
export function toUiStatus(dbStatus: string): string {
  switch (dbStatus) {
    case "aktif": return "active";
    case "menunggu_sertifikat": return "waiting_certificate";
    case "belum_terverifikasi": return "unverified";
    case "gagal": return "failed";
    case "pending_hapus": return "pending";
    default: return "unverified";
  }
}

type DnsRecord = { type: string; name: string; value: string; purpose?: string };

type DomainRow = {
  id: string;
  repo_id: string;
  owner_id: string;
  hostname: string;
  kind: string;
  provider: string;
  provider_id: string | null;
  status: string;
  status_detail: unknown;
  dns_records: unknown;
  verification_token: string | null;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  next_check_at: string | null;
  check_failures: number;
};

function domainJson(row: DomainRow) {
  return {
    id: row.id,
    /** `domain` = bentuk dashboard; `hostname` = bentuk draf/API. */
    domain: row.hostname,
    hostname: row.hostname,
    kind: row.kind,
    provider: row.provider,
    provider_id: row.provider_id,
    /** Status dalam kosakata dashboard; `status_db` = nilai mentah DB. */
    status: toUiStatus(row.status),
    status_db: row.status,
    dns_records: row.dns_records,
    verification_token: row.verification_token,
    /** `reason` = bentuk dashboard; `error_message` = bentuk draf. */
    reason: row.error_message,
    error_message: row.error_message,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_checked_at: row.last_checked_at,
  };
}

function dnsRecordList(v: unknown): DnsRecord[] {
  if (!Array.isArray(v)) return [];
  return (v as Array<Record<string, unknown>>)
    .filter((r) => r && typeof r.type === "string" && typeof r.value === "string")
    .map((r) => ({
      type: r.type as string,
      name: typeof r.name === "string" ? r.name : "",
      value: r.value as string,
      purpose: typeof r.purpose === "string" ? r.purpose : undefined,
    }));
}

/**
 * Instruksi verifikasi DNS untuk dashboard (AddDomainResponse.verification):
 * target CNAME + daftar langkah. Dashboard menampilkannya apa adanya.
 */
export function buildVerification(
  provider: string,
  dnsRecords: DnsRecord[],
): { method: string; target?: string; instructions: string[] } {
  const cname = dnsRecords.find((r) => r.type === "CNAME");
  const instructions = dnsRecords.map((r) => {
    const where = r.name ? `${r.type} ${r.name} → ${r.value}` : `${r.type} → ${r.value}`;
    return r.purpose ? `${where} (${r.purpose})` : where;
  });
  return {
    method: provider === "railway" ? "dns-railway" : "dns-cloudflare",
    target: cname?.value,
    instructions,
  };
}

/* ------------------------------------------------------------------ */
/* Helper DB                                                           */
/* ------------------------------------------------------------------ */

/** Jumlah slot Railway yang masih dipakai (semua status kecuali gagal). */
async function railwaySlotsUsed(): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM custom_domains
      WHERE provider='railway' AND status <> 'gagal'`,
  );
  return r.rows[0]?.n || 0;
}

async function railwaySlotsRemaining(): Promise<number> {
  return RAILWAY_DOMAIN_LIMIT - (await railwaySlotsUsed());
}

/**
 * Jumlah hostname Cloudflare yang dipakai SB Git (semua status kecuali
 * gagal). Hitungan DB lokal — murah dan selalu tersedia; angka live dari
 * API Cloudflare ada di endpoint GET .../domains/usage. Dipakai respons
 * daftar domain supaya dashboard bisa menampilkan pemakaian tanpa
 * fetch tambahan.
 */
async function cloudflareSlotsUsedDb(): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM custom_domains
      WHERE provider='cloudflare' AND status <> 'gagal'`,
  );
  return r.rows[0]?.n || 0;
}

/** Bentuk pemakaian Cloudflare untuk dashboard (lihat cloudflare.ts:
 *  limit selalu 100 — pagar biaya, bukan angka `allocated` Cloudflare). */
function cloudflareUsageJson(used: number): {
  used: number;
  limit: number;
  remaining: number;
  at_limit: boolean;
  source: string;
  free: boolean;
} {
  const limit = cloudflare.CLOUDFLARE_FREE_HOSTNAME_LIMIT;
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    at_limit: used >= limit,
    /** Angka ini dari DB lokal SB Git; /usage memberi angka live Cloudflare. */
    source: "db",
    free: true,
  };
}

/** Tentukan provider untuk hostname baru. Melempar Error berbahasa user bila tidak bisa. */
async function pickProvider(hostname: string): Promise<"railway" | "cloudflare"> {
  if (isApex(hostname)) {
    // Apex -> jalur C (riset §4.4). Tapi hormati alarm slot.
    const remaining = await railwaySlotsRemaining();
    const isPlatform = PLATFORM_DOMAINS.has(hostname);
    if (remaining <= RAILWAY_SLOT_ALARM && !isPlatform) {
      throw new Error(
        `Slot domain Railway hampir habis (tersisa ${remaining} dari ${RAILWAY_DOMAIN_LIMIT}). ` +
          `Domain apex seperti ${hostname} tidak bisa didaftarkan sekarang. ` +
          `Gunakan www.${hostname} (domain custom via Cloudflare) dan arahkan apex ke www lewat redirect di registrar Anda.`,
      );
    }
    if (remaining <= 0) {
      throw new Error(
        `Kuota domain Railway habis (${RAILWAY_DOMAIN_LIMIT}/${RAILWAY_DOMAIN_LIMIT}). ` +
          `Domain apex tidak bisa didaftarkan sampai ada slot kosong.`,
      );
    }
    return "railway";
  }
  // Non-apex -> jalur B (Cloudflare for SaaS). Tidak ada batas 20.
  return "cloudflare";
}

/**
 * Cari satu baris domain milik repo ini, berdasarkan UUID id ATAU
 * hostname (dashboard menghapus via hostname). Perbandingan `id=$1`
 * hanya dilakukan bila param berbentuk UUID — bila tidak, Postgres
 * menolak string non-UUID untuk kolom uuid.
 */
async function findDomain(repoId: string, idOrHostname: string): Promise<DomainRow | null> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrHostname);
  const { rows } = isUuid
    ? await pool.query<DomainRow>(
      "SELECT * FROM custom_domains WHERE (id=$1 OR hostname=$1) AND repo_id=$2",
      [idOrHostname, repoId],
    )
    : await pool.query<DomainRow>(
      "SELECT * FROM custom_domains WHERE hostname=$1 AND repo_id=$2",
      [idOrHostname, repoId],
    );
  return rows[0] || null;
}

/* ------------------------------------------------------------------ */
/* Routes (didaftarkan di kedua base)                                  */
/* ------------------------------------------------------------------ */

export function registerDomainRoutes(app: FastifyInstance): void {
  for (const base of BASES) {
    registerOnBase(app, base);
  }

  // ---- Kesehatan domain-sync (GAP-7) ----
  // GET /api/v1/admin/domain-sync/status — site admin saja (is_admin;
  // pola yang sama seperti SMTP di routes/users.ts). Rincian yang sama
  // juga ada di GET /health (field domain_sync, tanpa login) supaya
  // operator/pengecek deploy bisa melihatnya tanpa kredensial — isinya
  // hanya boolean + timestamp, tanpa nilai token.
  app.get("/api/v1/admin/domain-sync/status", async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    if (!user.is_admin) {
      return reply.code(403).send({ error: "only site admins can view domain sync status" });
    }
    return getDomainSyncStatus();
  });
}

function registerOnBase(app: FastifyInstance, base: string): void {
  // ---- Daftar domain repo ini (Admin saja: daftar ini memuat
  // verification_token + provider_id + dns_records + info kuota, jadi
  // anon di repo publik — dan kolaborator non-Admin — mendapat 404
  // gaya GitHub, bukan 403, supaya keberadaan datanya tersembunyi) ----
  app.get(base, async (req, reply) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const { rows } = await pool.query<DomainRow>(
      "SELECT * FROM custom_domains WHERE repo_id=$1 ORDER BY created_at",
      [repo.id],
    );
    const railwayRemaining = await railwaySlotsRemaining().catch(() => null);
    const cfUsed = await cloudflareSlotsUsedDb().catch(() => null);
    return {
      domains: rows.map(domainJson),
      // Info kuota untuk UI (tampilkan peringatan bila slot menipis).
      railway_slots_remaining: railwayRemaining,
      railway_domain_limit: RAILWAY_DOMAIN_LIMIT,
      // GAP-8: dari mana angka limit berasal ("env" = diset operator,
      // "default" = asumsi Pro 20 — belum dikonfirmasi untuk proyek ini).
      railway_domain_limit_source: RAILWAY_DOMAIN_LIMIT_SOURCE,
      // Pemakaian hostname Cloudflare gratis (dashboard menampilkan
      // "N/100 hostname gratis terpakai" dari field ini).
      cloudflare_usage: cfUsed === null ? null : cloudflareUsageJson(cfUsed),
    };
  });

  // ---- Pemakaian kuota domain (Admin saja, sama seperti daftar) ----
  // GET .../settings/domains/usage — dipakai dashboard untuk menampilkan
  // pemakaian ("N/100 hostname gratis terpakai") + slot Railway.
  // Angka Cloudflare `used` diambil LIVE dari API Cloudflare bila token
  // tersedia; bila panggilan live gagal, fallback ke hitungan DB lokal
  // (source: "db") supaya endpoint tetap menjawab, bukan 502.
  // Didaftarkan SEBELUM route :id supaya Fastify tidak menelan "usage"
  // sebagai id domain (route statis memang menang atas parametrik,
  // tapi urutan ini membuat niatnya eksplisit).
  app.get(`${base}/usage`, async (req, reply) => {
    const p = req.params as { owner: string; repo: string };
    await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const dbUsed = await cloudflareSlotsUsedDb().catch(() => null);
    let cfUsage: Record<string, unknown> | null =
      dbUsed === null ? null : { ...cloudflareUsageJson(dbUsed), live: false };
    try {
      const live = await cloudflare.getUsage();
      cfUsage = {
        used: live.used,
        limit: live.limit,
        remaining: live.remaining,
        at_limit: live.atLimit,
        source: "cloudflare",
        free: true,
        live: true,
      };
    } catch (e) {
      // Live gagal (token belum diset / API error): tetap kembalikan
      // angka DB + pesan error, jangan gagalkan endpoint.
      if (cfUsage) cfUsage.live_error = errMessage(e);
    }
    const railwayUsed = await railwaySlotsUsed().catch(() => null);
    return {
      cloudflare: cfUsage,
      railway:
        railwayUsed === null
          ? null
          : {
            used: railwayUsed,
            limit: RAILWAY_DOMAIN_LIMIT,
            limit_source: RAILWAY_DOMAIN_LIMIT_SOURCE,
            remaining: Math.max(0, RAILWAY_DOMAIN_LIMIT - railwayUsed),
          },
    };
  });

  // ---- Tambah domain ----
  app.post(base, async (req, reply) => {
    const p = req.params as { owner: string; repo: string };
    const repo = await getRepo(p.owner, p.repo);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    const user = await requireAuth(req, reply);
    if (!user) return;
    // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a): repo privat
    // yang tak bisa dibaca pemanggil menjawab 404 seperti repo tak ada,
    // bukan 403. Bisa baca tapi tak bisa tulis → tetap 403.
    if (repo.visibility !== "public" && !(await canReadRepoAsync(user, repo))) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    if (!(await canWriteRepo(user, repo))) {
      return reply.code(403).send({ error: "Only the repo owner or a collaborator with Write access can add domains" });
    }
    // Dashboard mengirim { domain }, draf/API mengirim { hostname }.
    const b = (req.body || {}) as { hostname?: string; domain?: string };
    const hostname = normalizeHostname(b.hostname || b.domain || "");
    if (!hostname) {
      return reply.code(400).send({
        error:
          "hostname tidak valid. Gunakan domain penuh seperti www.toko-x.com atau toko-x.com (huruf, angka, strip, dan titik saja; tanpa http://, tanpa path, tanpa wildcard *).",
      });
    }

    // Tolak bila hostname sudah dipakai repo lain (UNIQUE hostname di DB
    // adalah pengaman terakhir; cek ini memberi pesan yang jelas).
    const clash = await pool.query<{ repo_id: string }>(
      "SELECT repo_id FROM custom_domains WHERE hostname=$1",
      [hostname],
    );
    if (clash.rows.length) {
      if (clash.rows[0].repo_id === repo.id) {
        return reply.code(409).send({ error: `Domain ${hostname} sudah terdaftar untuk repo ini` });
      }
      return reply.code(409).send({
        error: `Domain ${hostname} sudah dipakai oleh repo lain di SB Git. Bila ini domain Anda, hapus dulu pendaftarannya dari repo tersebut.`,
      });
    }

    // GAP-1 (lanjutan): jangan daftarkan domain ke repo yang Pages-nya
    // dimatikan admin — domain itu tidak akan pernah tersaji.
    // (Repo tanpa baris repo_pages dianggap Pages aktif — perilaku live.)
    const pagesSettings = await getPagesSettings(repo.id).catch(() => null);
    if (pagesSettings && !pagesSettings.enabled) {
      return reply.code(409).send({
        error: `Pages is disabled for this repository — enable Pages in Settings → Pages & Domain Custom first.`,
      });
    }

    // GAP-10: batas domain per repo + rate limit pendaftaran, supaya
    // spam pendaftaran tidak menghabiskan kuota provider (100 CF /
    // slot Railway). Dihitung dari baris DB (status gagal tidak dihitung
    // ke batas per repo; rate limit menghitung semua percobaan tersimpan
    // 1 jam terakhir).
    const perRepo = await pool.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM custom_domains WHERE repo_id=$1 AND status <> 'gagal'",
      [repo.id],
    );
    if ((perRepo.rows[0]?.n || 0) >= MAX_DOMAINS_PER_REPO) {
      return reply.code(409).send({
        error: `Batas domain custom per repo tercapai (${MAX_DOMAINS_PER_REPO}). Hapus domain yang tidak dipakai untuk menambah yang baru.`,
      });
    }
    const recent = await pool.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM custom_domains WHERE repo_id=$1 AND created_at >= NOW() - INTERVAL '1 hour'",
      [repo.id],
    );
    if ((recent.rows[0]?.n || 0) >= DOMAIN_POSTS_PER_HOUR) {
      return reply.code(429).send({
        error: `Terlalu banyak pendaftaran domain untuk repo ini (maks ${DOMAIN_POSTS_PER_HOUR}/jam). Coba lagi nanti.`,
      });
    }

    // Pilih provider (apex -> Railway, non-apex -> Cloudflare).
    let provider: "railway" | "cloudflare";
    try {
      provider = await pickProvider(hostname);
    } catch (e) {
      return reply.code(409).send({ error: errMessage(e) });
    }

    // Daftarkan ke provider DULU (sebelum simpan baris DB), supaya
    // provider_id + instruksi DNS yang disimpan selalu nyata.
    // Bila provider gagal, tidak ada baris sampah di DB.
    let providerId: string | null = null;
    let dnsRecords: DnsRecord[] = [];
    let verificationToken: string | null = null;
    let statusDetail: Record<string, unknown> = {};
    try {
      if (provider === "railway") {
        const created = await railway.create(hostname);
        providerId = created.status.id;
        verificationToken = created.verificationToken;
        statusDetail = created.status as unknown as Record<string, unknown>;
        dnsRecords = created.status.dnsRecords.map((r) => ({
          type: r.type,
          name: r.name,
          value: r.value,
          purpose:
            r.type === "TXT"
              ? "Verifikasi kepemilikan domain (wajib)"
              : "Arahkan domain ke Railway Pages",
        }));
        // Tambahkan TXT verifikasi sebagai record terpisah bila ada.
        if (verificationToken) {
          dnsRecords.push({
            type: "TXT",
            name: "_railway-verify",
            value: verificationToken,
            purpose: "Verifikasi kepemilikan domain (wajib)",
          });
        }
      } else {
        const created = await cloudflare.create(hostname);
        providerId = created.id;
        statusDetail = created as unknown as Record<string, unknown>;
        dnsRecords = [
          {
            type: "CNAME",
            name: hostname,
            value: process.env.CLOUDFLARE_SAAS_CNAME_TARGET || "customers.sbmedia.my.id",
            purpose: "Arahkan domain ke SB Git Pages (satu-satunya langkah manual)",
          },
        ];
        if (created.ssl.txt_name && created.ssl.txt_value) {
          dnsRecords.push({
            type: "TXT",
            name: created.ssl.txt_name,
            value: created.ssl.txt_value,
            purpose: "Validasi sertifikat (pre-validasi: sertifikat bisa terbit sebelum CNAME dipindah)",
          });
          verificationToken = created.ssl.txt_value;
        }
        if (created.ssl.cname) {
          dnsRecords.push({
            type: "CNAME",
            name: `_acme-challenge.${hostname}`,
            value: created.ssl.cname,
            purpose: "Delegated DCV — supaya renewal sertifikat otomatis tanpa repot",
          });
        }
      }
    } catch (e) {
      // Batas gratis 100 hostname Cloudflare tercapai: ini penolakan
      // kebijakan (409), bukan kegagalan provider (502) — pesannya sudah
      // berbahasa user dari CloudflareFreeLimitError.
      if (e instanceof cloudflare.CloudflareFreeLimitError) {
        return reply.code(409).send({ error: errMessage(e) });
      }
      // Pesan error provider ditampilkan apa adanya (riset §7.2).
      return reply.code(502).send({
        error: `Gagal mendaftarkan domain ke ${provider === "railway" ? "Railway" : "Cloudflare"}: ${errMessage(e)}`,
      });
    }

    const { rows } = await pool.query<DomainRow>(
      `INSERT INTO custom_domains
         (repo_id, owner_id, hostname, kind, provider, provider_id, status,
          status_detail, dns_records, verification_token, created_by, next_check_at)
       VALUES ($1,$2,$3,'custom',$4,$5,'belum_terverifikasi',$6,$7,$8,$9, NOW() + INTERVAL '1 minute')
       RETURNING *`,
      [
        repo.id,
        repo.owner_id,
        hostname,
        provider,
        providerId,
        JSON.stringify(statusDetail),
        JSON.stringify(dnsRecords),
        verificationToken,
        user.id,
      ],
    );
    await audit(user.id, "domain.add", repo.id, {
      hostname,
      provider,
      provider_id: providerId,
    });
    // Bentuk respons: field datar untuk dashboard live (domain/status/
    // verification) + `record` lengkap bentuk draf.
    return reply.code(201).send({
      domain: hostname,
      status: "unverified",
      verification: buildVerification(provider, dnsRecords),
      record: domainJson(rows[0]),
    });
  });

  // ---- Status satu domain (Admin saja, alasan sama seperti daftar) ----
  app.get(`${base}/:id`, async (req, reply) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Admin");
    const row = await findDomain(repo.id, p.id);
    if (!row) return reply.code(404).send({ error: "Domain not found" });
    return { domain: domainJson(row) };
  });

  // ---- Hapus domain ----
  app.delete(`${base}/:id`, async (req, reply) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const repo = await getRepo(p.owner, p.repo);
    if (!repo) return reply.code(404).send({ error: "Repository not found" });
    const user = await requireAuth(req, reply);
    if (!user) return;
    // Aturan oracle repo privat (Tim SB Git Lanjutan, 3a): lihat POST
    // di atas — privat tak terbaca → 404, bukan 403.
    if (repo.visibility !== "public" && !(await canReadRepoAsync(user, repo))) {
      return reply.code(404).send({ error: "Repository not found" });
    }
    if (!(await canWriteRepo(user, repo))) {
      return reply.code(403).send({ error: "Only the repo owner or a collaborator with Write access can remove domains" });
    }
    const row = await findDomain(repo.id, p.id);
    if (!row) return reply.code(404).send({ error: "Domain not found" });

    // Hapus di provider dulu; bila provider gagal, tandai pending_hapus
    // dan biarkan worker domain-sync menyelesaikan penghapusannya.
    let providerDeleteOk = true;
    try {
      if (row.provider === "railway" && row.provider_id) {
        providerDeleteOk = await railway.remove(row.provider_id);
      } else if (row.provider === "cloudflare" && row.provider_id) {
        await cloudflare.remove(row.provider_id);
      }
    } catch (e) {
      providerDeleteOk = false;
      await pool.query(
        `UPDATE custom_domains SET status='pending_hapus', error_message=$2,
           updated_at=NOW(), next_check_at=NOW() + INTERVAL '1 minute'
         WHERE id=$1`,
        [row.id, errMessage(e)],
      );
      await audit(user.id, "domain.remove_failed", repo.id, {
        hostname: row.hostname,
        provider: row.provider,
        error: errMessage(e),
      });
      return reply.send({
        ok: true,
        warning:
          `Domain ${row.hostname} ditandai untuk dihapus, tetapi penghapusan di ` +
          `${row.provider} gagal (${errMessage(e)}). Worker akan mencoba lagi otomatis.`,
      });
    }

    await pool.query("DELETE FROM custom_domains WHERE id=$1", [row.id]);
    await audit(user.id, "domain.remove", repo.id, {
      hostname: row.hostname,
      provider: row.provider,
      provider_delete_ok: providerDeleteOk,
    });
    return { ok: true, hostname: row.hostname };
  });
}

/**
 * Resolve hostname custom -> repo yang dilayaninya. Hanya hostname
 * dengan status 'aktif' yang dilayani; yang lain diperlakukan seolah
 * tidak ada (404 halaman SB Git). Didelegasikan ke domains/host
 * (satu-satunya penentu routing) supaya tidak ada dua query yang bisa
 * berbeda hasilnya.
 */
export async function resolveCustomDomain(
  hostname: string,
): Promise<{ repo: DbRepo } | null> {
  const repo = await resolvePagesRepo(hostname);
  return repo ? { repo } : null;
}
