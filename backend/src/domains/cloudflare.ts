/**
 * SB Git — domains/cloudflare.ts
 *
 * Client REST Cloudflare for SaaS (Custom Hostnames) untuk domain custom
 * milik user (jalur B, riset §4). Endpoint:
 *   https://api.cloudflare.com/client/v4/zones/{zone_id}/custom_hostnames
 * Dokumen resmi: developers.cloudflare.com/cloudflare-for-platforms/
 * cloudflare-for-saas/start/getting-started/
 *
 * Peran jalur ini (riset §4): SATU-SATUNYA jalur domain custom yang
 * skalanya tidak dibatasi Railway (100 hostname pertama termasuk di
 * paket Free/Pro/Business, lalu $0,10/hostname/bulan, maks self-service
 * 50.000). Semua domain user ke-21+ WAJIB lewat sini.
 *
 * PAGAR BIAYA — BATAS KERAS 100 (Worker 3, 2026-12-02): angka
 * CLOUDFLARE_FREE_HOSTNAME_LIMIT di bawah adalah batas keras di kode.
 * create() menghitung dulu pemakaian lewat API Cloudflare dan MENOLAK
 * hostname ke-101 dengan CloudflareFreeLimitError SEBELUM memanggil
 * POST — jadi tagihan $0,10/hostname/bulan TIDAK PERNAH bisa terjadi.
 * create() adalah satu-satunya fungsi di modul ini yang membuat
 * hostname, dan route POST /domains adalah satu-satunya pemanggilnya,
 * jadi tidak ada jalur kode yang bisa melewati batas ini.
 *
 * DUA STATUS, JANGAN DICAMPUR (riset §4.2):
 * - status: validasi kepemilikan hostname (pending -> active).
 * - ssl.status: penerbitan sertifikat (pending_validation -> active).
 * Domain baru dianggap AKTIF bila KEDUANYA active. Ada kasus nyata di
 * mana status=active tapi ssl.status masih pending_validation dan situs
 * belum bisa diakses.
 *
 * PRASYARAT YANG BELUM TERBUKTI (riset §4.3, §8.1 uji #1):
 * Cloudflare TIDAK mengubah Host header secara default, sedangkan
 * Railway edge menolak Host yang tidak terdaftar di service. Jalur B
 * HANYA bekerja bila ada Worker/Snippet yang me-rewrite Host ke
 * hostname origin terdaftar (pages-origin.sbmedia.my.id) + menyisipkan
 * X-SbGit-Original-Host + X-SbGit-Edge-Secret. Header HARUS kustom:
 * Railway MENIMPA X-Forwarded-Host (diisi host asli) di setiap request,
 * jadi hostname asli tidak bisa disampaikan lewat header itu.
 * Konfigurasi ujung-ke-ujung itu BELUM ADA bukti yang bekerja untuk
 * Railway — uji go/no-go #1 wajib lolos SEBELUM jalur ini dijanjikan
 * ke user. Jika uji gagal, jalur B DITUNDA dan jalur C (maks 20 domain)
 * jadi satu-satunya domain custom sementara.
 *
 * CATATAN API:
 * - Tidak ada webhook status hostname di paket non-Enterprise — status
 *   hanya bisa dibaca dengan POLLING (worker domain-sync).
 * - Rate limit penerbitan ~15 sertifikat/menit menurut panduan pihak
 *   ketiga (tidak ada di dokumen resmi) — perlakukan sebagai batas
 *   operasional: antrekan pembuatan hostname, jangan burst.
 * - Hostname yang masih pending IKUT DIHITUNG kuota sampai dihapus —
 *   worker wajib menghapus pendaftaran pending yang ditinggalkan >30 hari.
 * - Apex customer TIDAK didukung penuh di paket non-Enterprise
 *   (Apex Proxying = Enterprise). Apex diarahkan ke jalur C (Railway),
 *   bukan ke modul ini (riset §4.4).
 *
 * AUDIT FITUR BERBAYAR (diperiksa 2026-12-02, Worker 3 — jalur B
 * paket FREE, tidak ada add-on berbayar):
 * Modul ini HANYA memanggil endpoint berikut — semuanya termasuk
 * paket Free, tidak ada satu pun yang menagih:
 *   POST   /zones/{zone_id}/custom_hostnames
 *   GET    /zones/{zone_id}/custom_hostnames?page&per_page (hitung kuota)
 *   GET    /zones/{zone_id}/custom_hostnames/{id} (polling status)
 *   DELETE /zones/{zone_id}/custom_hostnames/{id}
 *   GET    /zones/{zone_id}/custom_hostnames/quota (dicoba dulu oleh
 *          getQuota; bila 404, fallback ke hitungan list di atas)
 * TIDAK PERNAH dipakai di modul ini (semua berbayar / Enterprise):
 *   - Advanced Certificate Manager / upload custom certificate
 *     (ssl.type selalu "dv", sertifikat dikelola Cloudflare)
 *   - Apex Proxying / BYOIP (apex tidak pernah dikirim ke modul ini;
 *     route memilih Railway untuk apex — lihat routes/domains.ts)
 *   - Wildcard custom hostname, selectable CA, custom metadata
 *   - Opsi SSL berbayar lainnya (ssl.settings di create() hanya
 *     http2 / min_tls_version / tls_1_3 — pengaturan standar gratis)
 *   - Webhook status hostname (Enterprise-only; modul ini polling)
 *
 * Gaya kode mengikuti backend yang sudah ada: fetch global, error
 * dilempar sebagai Error biasa, AbortSignal.timeout untuk batas waktu.
 *
 * Salinan verbatim draf ~/workspace/sb-git-domains-draft/domains-cloudflare.ts
 * (hanya header ini yang disesuaikan ke lokasi akhir).
 */

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export type CloudflareHostnameStatus = "pending" | "active" | "deleted" | "moved";
export type CloudflareSslStatus =
  | "initializing"
  | "pending_validation"
  | "pending_deployment"
  | "pending_expiry"
  | "active"
  | "expired"
  | "deleted";

export type CloudflareCustomHostname = {
  id: string;
  hostname: string;
  /** Validasi kepemilikan hostname. */
  status: CloudflareHostnameStatus;
  ssl: {
    /** Metode DCV: "http" | "txt" | "email". Modul ini memakai "txt". */
    method: string;
    type: string;
    status: CloudflareSslStatus;
    /** Bila DCV txt: nama + nilai record verifikasi. */
    txt_name?: string | null;
    txt_value?: string | null;
    /** Bila DCV http: token validasi. */
    http_url?: string | null;
    /** Bila Delegated DCV: nama CNAME yang didelegasikan. */
    cname?: string | null;
  };
  /** Error dari Cloudflare (mis. "does not CNAME to this zone"). */
  errors?: string[];
  created_at?: string;
};

export type CloudflareQuota = {
  /** Jumlah hostname yang sudah dipakai (termasuk yang pending). */
  used: number;
  /** Jumlah hostname yang termasuk di paket saat ini. */
  allocated: number;
  /** Batas keras self-service (50.000 di paket non-Enterprise). */
  hard_cap: number;
};

/* ------------------------------------------------------------------ */
/* Pagar biaya: batas keras 100 hostname gratis (paket Free)           */
/* ------------------------------------------------------------------ */

/**
 * Batas keras hostname Cloudflare for SaaS yang boleh dibuat SB Git.
 * Cloudflare: 100 hostname pertama termasuk di paket Free/Pro/Business;
 * hostname ke-101+ dikenakan $0,10/hostname/bulan (riset §4). Nilai ini
 * adalah PAGAR BIAYA: create() di bawah menolak hostname ke-101 sebelum
 * memanggil API, dan tidak ada fungsi lain di modul ini yang membuat
 * hostname — jadi tagihan itu tidak pernah bisa terjadi. Jangan naikkan
 * angka ini tanpa persetujuan eksplisit user + anggaran, karena setiap
 * hostname di atas 100 adalah biaya bulanan nyata.
 */
export const CLOUDFLARE_FREE_HOSTNAME_LIMIT = 100;

/** Dilempar create() bila pemakaian sudah mencapai batas gratis. */
export class CloudflareFreeLimitError extends Error {
  /** Jumlah hostname yang sedang terpakai (pending + active). */
  used: number;
  /** Batas gratis (100). */
  limit: number;

  constructor(used: number, limit: number = CLOUDFLARE_FREE_HOSTNAME_LIMIT) {
    super(
      `Batas gratis 100 hostname sudah tercapai (${used}/${limit} terpakai). ` +
        `Hapus hostname yang tidak dipakai dulu untuk menambah yang baru. ` +
        `Hostname tambahan di atas ${limit} dikenakan biaya $0,10/hostname/bulan oleh Cloudflare, ` +
        `jadi SB Git tidak pernah membuatnya otomatis.`,
    );
    this.name = "CloudflareFreeLimitError";
    this.used = used;
    this.limit = limit;
  }
}

/** Pemakaian hostname Cloudflare (untuk dashboard + endpoint /usage). */
export type CloudflareUsage = {
  /** Hostname yang menempati kuota (status pending + active). */
  used: number;
  /** Batas gratis (= CLOUDFLARE_FREE_HOSTNAME_LIMIT). */
  limit: number;
  /** Sisa slot gratis (0 bila sudah di batas). */
  remaining: number;
  /** true bila used >= limit (pendaftaran baru diblokir). */
  atLimit: boolean;
};

export class CloudflareApiError extends Error {
  status: number;
  cfErrors: Array<{ code: number; message: string }>;

  constructor(
    message: string,
    status: number,
    cfErrors: Array<{ code: number; message: string }> = [],
  ) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.cfErrors = cfErrors;
  }
}

/**
 * Konfigurasi dibaca dari env server-side.
 * - CLOUDFLARE_API_TOKEN: API token dengan cakupan
 *   `Zone:SSL and Certificates:Edit` + `Zone:Custom Hostnames:Edit`
 *   (cakupan persis dikonfirmasi saat setup token — riset §7.1).
 *   JANGAN pakai Global API Key.
 * - CLOUDFLARE_ZONE_ID: zone id zona SaaS (sbmedia.my.id).
 * - CLOUDFLARE_SAAS_CNAME_TARGET: CNAME yang diminta dipasang user,
 *   mis. "customers.sbmedia.my.id" (record ter-proxy di zona SaaS yang
 *   mengarah ke fallback origin).
 */
function cloudflareConfig(): {
  token: string;
  zoneId: string;
  cnameTarget: string;
} {
  const token = process.env.CLOUDFLARE_API_TOKEN || "";
  const zoneId = process.env.CLOUDFLARE_ZONE_ID || "";
  const cnameTarget = process.env.CLOUDFLARE_SAAS_CNAME_TARGET || "";
  if (!token || !zoneId || !cnameTarget) {
    throw new Error(
      "Cloudflare for SaaS client is not configured: set CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID and CLOUDFLARE_SAAS_CNAME_TARGET (server-side secrets, never in the browser)",
    );
  }
  return { token, zoneId, cnameTarget };
}

type CloudflareResponse<T> = {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
  result_info?: { page: number; per_page: number; total_count: number; count: number };
};

/**
 * Satu panggilan REST ke API Cloudflare. Melempar CloudflareApiError
 * dengan pesan error asli Cloudflare (ditampilkan apa adanya ke user,
 * riset §7.2 — jangan diterjemahkan sampai kehilangan informasi).
 */
async function cloudflareFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const { token } = cloudflareConfig();
  const res = await fetch(`${CLOUDFLARE_API_BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  let json: CloudflareResponse<T>;
  try {
    json = (await res.json()) as CloudflareResponse<T>;
  } catch {
    throw new CloudflareApiError(
      `Cloudflare API returned non-JSON response (HTTP ${res.status})`,
      res.status,
    );
  }
  if (!res.ok || !json.success) {
    const msg =
      json.errors?.map((e) => e.message).join("; ") ||
      `Cloudflare API error (HTTP ${res.status})`;
    throw new CloudflareApiError(msg, res.status, json.errors || []);
  }
  return json.result;
}

/**
 * Daftarkan hostname customer sebagai custom hostname di zona SaaS.
 * Metode DCV "txt" + Delegated DCV bila memungkinkan, supaya renewal
 * sertifikat tidak merepotkan user lagi (riset §7.3 jalur B).
 *
 * Instruksi DNS yang dikembalikan pemanggil (route) untuk ditampilkan
 * ke user:
 *   1. CNAME  <hostname> -> CLOUDFLARE_SAAS_CNAME_TARGET
 *      (satu-satunya langkah manual user; pre-validasi TXT di bawah
 *      memungkinkan sertifikat terbit SEBELUM cutover — riset §4.1)
 *   2. TXT    <ssl.txt_name> -> <ssl.txt_value>  (bila DCV txt)
 *   3. CNAME  _acme-challenge.<hostname> -> <ssl.cname> (bila Delegated DCV)
 *
 * CATATAN: hostname yang didaftarkan di sini BELUM tentu bisa dilayani
 * sampai Worker/Snippet Host-rewrite aktif (uji go/no-go #1). Jangan
 * tampilkan "segera aktif" sebelum uji itu lolos.
 *
 * PAGAR BIAYA: fungsi ini menghitung pemakaian dulu lewat getUsage()
 * dan MENOLAK hostname ke-101 dengan CloudflareFreeLimitError SEBELUM
 * POST — POST tidak pernah dipanggil untuk hostname ke-101. Ini
 * satu-satunya fungsi pembuat hostname di modul ini, dan route POST
 * /domains adalah satu-satunya pemanggilnya.
 */
export async function create(
  hostname: string,
): Promise<CloudflareCustomHostname> {
  const usage = await getUsage();
  if (usage.atLimit) {
    throw new CloudflareFreeLimitError(usage.used, usage.limit);
  }
  const { zoneId } = cloudflareConfig();
  return cloudflareFetch<CloudflareCustomHostname>(
    `/zones/${zoneId}/custom_hostnames`,
    {
      method: "POST",
      body: JSON.stringify({
        hostname,
        ssl: {
          method: "txt",
          type: "dv",
          // "default" = sertifikat dikelola Cloudflare (Let's Encrypt /
          // Google Trust Services, dipilih Cloudflare). Jangan set
          // custom certificate — itu Enterprise-only.
          settings: { http2: "on", min_tls_version: "1.2", tls_1_3: "on" },
        },
      }),
    },
  );
}

/**
 * Baca status terkini satu custom hostname (dipakai worker domain-sync
 * untuk polling). AKTIF hanya bila result.status === "active" DAN
 * result.ssl.status === "active".
 */
export async function getStatus(
  id: string,
): Promise<CloudflareCustomHostname> {
  const { zoneId } = cloudflareConfig();
  return cloudflareFetch<CloudflareCustomHostname>(
    `/zones/${zoneId}/custom_hostnames/${id}`,
  );
}

/** true hanya bila hostname + sertifikat keduanya active (riset §4.2). */
export function isActive(h: CloudflareCustomHostname): boolean {
  return h.status === "active" && h.ssl.status === "active";
}

export type CloudflareHostnameList = {
  hostnames: CloudflareCustomHostname[];
  /** Total hostname terdaftar menurut Cloudflare (semua status). */
  totalCount: number;
};

/**
 * Daftar custom hostname (satu halaman). Dipakai penghitung kuota dan
 * fallback getQuota. result_info.total_count menghitung semua hostname
 * yang terdaftar (termasuk pending) — persis definisi kuota Cloudflare.
 */
export async function listHostnames(
  page = 1,
  perPage = 100,
): Promise<CloudflareHostnameList> {
  const { token, zoneId } = cloudflareConfig();
  const res = await fetch(
    `${CLOUDFLARE_API_BASE}/zones/${zoneId}/custom_hostnames?per_page=${perPage}&page=${page}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    },
  );
  let json: CloudflareResponse<CloudflareCustomHostname[]>;
  try {
    json = (await res.json()) as CloudflareResponse<CloudflareCustomHostname[]>;
  } catch {
    throw new CloudflareApiError(
      `Cloudflare API returned non-JSON response (HTTP ${res.status})`,
      res.status,
    );
  }
  if (!res.ok || !json.success) {
    const msg =
      json.errors?.map((e) => e.message).join("; ") ||
      `Cloudflare API error (HTTP ${res.status})`;
    throw new CloudflareApiError(msg, res.status, json.errors || []);
  }
  const hostnames = json.result || [];
  return {
    hostnames,
    totalCount: json.result_info?.total_count ?? hostnames.length,
  };
}

/**
 * Jumlah hostname yang menempati kuota: status pending + active.
 * "deleted"/"moved" tidak menempati kuota (sudah dihapus/dipindah).
 * total_count TIDAK dipakai mentah-mentah: halaman dihitung satu-satu
 * supaya angka ini persis jumlah yang menempati kuota. Paginasi
 * berhenti bila halaman terakhir parsial atau sudah melewati total.
 */
export async function countHostnames(): Promise<number> {
  let used = 0;
  let page = 1;
  for (;;) {
    const { hostnames, totalCount } = await listHostnames(page, 100);
    for (const h of hostnames) {
      if (h.status === "pending" || h.status === "active") used++;
    }
    if (hostnames.length < 100 || page * 100 >= totalCount) break;
    page++;
    // Pengaman: maks self-service 50.000 hostname (riset §4).
    if (page > 500) break;
  }
  return used;
}

/**
 * Pemakaian hostname Cloudflare untuk dashboard / endpoint /usage.
 * `limit` selalu CLOUDFLARE_FREE_HOSTNAME_LIMIT (100) — BUKAN angka
 * `allocated` dari getQuota — karena di atas 100 Cloudflare menagih
 * $0,10/hostname/bulan, dan SB Git tidak pernah mau sampai ke sana.
 */
export async function getUsage(): Promise<CloudflareUsage> {
  const used = await countHostnames();
  return {
    used,
    limit: CLOUDFLARE_FREE_HOSTNAME_LIMIT,
    remaining: Math.max(0, CLOUDFLARE_FREE_HOSTNAME_LIMIT - used),
    atLimit: used >= CLOUDFLARE_FREE_HOSTNAME_LIMIT,
  };
}

/**
 * Hapus custom hostname dari zona SaaS. Dipakai saat user menghapus
 * domain (status internal pending_hapus) dan saat worker membersihkan
 * pendaftaran pending yang ditinggalkan >30 hari (hemat kuota —
 * hostname pending ikut dihitung sampai dihapus, riset §4.2).
 */
export async function remove(id: string): Promise<void> {
  const { zoneId } = cloudflareConfig();
  await cloudflareFetch<unknown>(`/zones/${zoneId}/custom_hostnames/${id}`, {
    method: "DELETE",
  });
}

/** Alias penamaan: modul ini diekspor sebagai delete() di dokumen riset. */
export const deleteHostname = remove;

/**
 * Baca kuota custom hostname zona ini (used / allocated / hard_cap).
 * Dipakai worker domain-sync untuk alarm + menonaktifkan pendaftaran
 * baru bila kuota habis.
 *
 * CATATAN KEJUJURAN: path endpoint kuota ini ditulis mengikuti pola
 * REST Cloudflare (`/zones/{zone_id}/custom_hostnames/quota`) dan
 * dokumentasi "Quotas and billing", tetapi BELUM DIVERIFIKASI lewat
 * panggilan nyata. Bila endpoint ini 404 saat uji, fallback-nya:
 * GET /zones/{zone_id}/custom_hostnames?per_page=1 lalu baca
 * result_info.total_count sebagai `used` (total_count menghitung
 * semua hostname termasuk pending — persis definisi kuota).
 */
export async function getQuota(): Promise<CloudflareQuota> {
  const { zoneId } = cloudflareConfig();
  try {
    return await cloudflareFetch<CloudflareQuota>(
      `/zones/${zoneId}/custom_hostnames/quota`,
    );
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) {
      // Fallback: total_count dari listing (lihat catatan di atas).
      const { totalCount } = await listHostnames(1, 1);
      return { used: totalCount, allocated: 100, hard_cap: 50000 };
    }
    throw err;
  }
}
