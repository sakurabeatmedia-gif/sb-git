/**
 * SB Git — domains/railway.ts
 *
 * Client GraphQL Railway untuk pendaftaran domain custom (jalur C, riset §5).
 * Endpoint: POST https://backboard.railway.com/graphql/v2
 * (API yang sama dengan dashboard Railway; dokumen resmi:
 *  docs.railway.com/integrations/api/manage-domains).
 *
 * Peran jalur ini (riset §5.3): jembatan untuk <= 20 domain pertama
 * (domain platform sendiri + pilot). BUKAN solusi skala — batas keras
 * Pro 20 domain/service dan Railway menolak menaikkannya untuk
 * multi-tenant. Domain ke-21+ wajib lewat jalur B (Cloudflare SaaS).
 *
 * KEAMANAN TOKEN (riset §5.1):
 * - Pakai WORKSPACE token (satu workspace), bukan token akun.
 * - Token TIDAK punya mode read-only: token yang bocor bisa membaca env
 *   var plaintext dan mengubah resource. Simpan sebagai secret
 *   server-side (env Railway), JANGAN PERNAH dikirim ke browser.
 * - Token hanya tampil sekali saat dibuat di railway.com/account/tokens.
 *
 * YANG BELUM TERBUKTI (riset §5.2, §8.1 uji #2):
 * - Laporan forum 2024: customDomainCreate hanya mengembalikan id +
 *   edgeId, dan field status/cnameCheck error "Problem processing
 *   request". Dokumen resmi saat ini menampilkan status.dnsRecords
 *   sebagai bagian respons. Kode di bawah MENANGANI KEDUA KASUS:
 *   bila respons create tidak membawa dnsRecords/token, otomatis
 *   query lanjutan customDomain(id). Uji #2 wajib membuktikan yang
 *   mana yang benar di instalasi ini sebelum membangun di atasnya.
 * - Apakah API menerima string wildcard ("*.pages.sbmedia.my.id")?
 *   Tidak ada bukti di dokumen resmi — asumsikan TIDAK sampai diuji.
 *   Wildcard dipasang sekali via dashboard (riset §3.4).
 *
 * Gaya kode mengikuti backend yang sudah ada: fetch global (seperti
 * settings.ts deliverOnce), error dilempar sebagai Error biasa,
 * AbortSignal.timeout untuk batas waktu.
 *
 * Salinan verbatim draf ~/workspace/sb-git-domains-draft/domains-railway.ts
 * (hanya header ini yang disesuaikan ke lokasi akhir).
 */

const RAILWAY_GRAPHQL_URL = "https://backboard.railway.com/graphql/v2";

/** Status DNS per record, sesuai skema publik Railway. */
export type RailwayDnsRecordStatus = "PENDING" | "VALID" | "INVALID";
export type RailwayCertificateStatus = "PENDING" | "ISSUED" | "FAILED";

/** Satu record DNS yang harus dipasang user (dari status.dnsRecords). */
export type RailwayDnsRecord = {
  /** Mis. "_railway-verify" atau "@" — nama record relatif ke domain. */
  name: string;
  /** "CNAME" | "TXT". */
  type: string;
  /** Nilai record (target CNAME *.up.railway.app / nilai TXT). */
  value: string;
  status: RailwayDnsRecordStatus;
  /** Pesan dari Railway bila status INVALID (tampilkan apa adanya). */
  message?: string | null;
};

export type RailwayDomainStatus = {
  id: string;
  domain: string;
  /** true bila TXT verifikasi kepemilikan sudah VALID. */
  verified: boolean;
  certificateStatus: RailwayCertificateStatus;
  certificateErrorMessage?: string | null;
  certificateErrorType?: string | null;
  /** true bila kegagalan sertifikat masih bisa dicoba lagi. */
  certificateRetryable?: boolean | null;
  dnsRecords: RailwayDnsRecord[];
  /** Apakah CNAME routing sudah mengarah ke target Railway. */
  cnameCheck?: boolean | null;
  /** true bila hostname ini wildcard. */
  isWildcard?: boolean | null;
};

export class RailwayApiError extends Error {
  status: number;
  /** Nilai header Retry-After (detik) bila ada; 0 = tidak ada. */
  retryAfterSeconds: number;
  /** Sisa kuota dari header X-RateLimit-Remaining bila dibaca. */
  rateLimitRemaining: number | null;

  constructor(
    message: string,
    status: number,
    retryAfterSeconds = 0,
    rateLimitRemaining: number | null = null,
  ) {
    super(message);
    this.name = "RailwayApiError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.rateLimitRemaining = rateLimitRemaining;
  }
}

/**
 * Konfigurasi dibaca dari env server-side. RAILWAY_API_TOKEN wajib
 * (workspace token). PROJECT_ID / ENVIRONMENT_ID / SERVICE_ID menunjuk
 * ke service Pages (bukan service aplikasi utama — lihat riset §3.3
 * soal pemisahan service agar kuota domain tidak bentrok).
 */
function railwayConfig(): {
  token: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
} {
  const token = process.env.RAILWAY_API_TOKEN || "";
  const projectId = process.env.RAILWAY_PROJECT_ID || "";
  const environmentId = process.env.RAILWAY_ENVIRONMENT_ID || "";
  const serviceId = process.env.RAILWAY_SERVICE_ID || "";
  if (!token || !projectId || !environmentId || !serviceId) {
    throw new Error(
      "Railway domain client is not configured: set RAILWAY_API_TOKEN, RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT_ID and RAILWAY_SERVICE_ID (server-side secrets, never in the browser)",
    );
  }
  return { token, projectId, environmentId, serviceId };
}

type GraphQLResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
};

/**
 * Satu panggilan GraphQL. Membaca header X-RateLimit-* (riset §5.1:
 * Hobby 1.000 req/jam + 10 req/detik; Pro 10.000 req/jam + 50 req/detik)
 * dan melempar RailwayApiError(429) bila limit kena — pemanggil (worker
 * domain-sync) WAJIB berhenti memanggil Railway sampai Retry-After
 * berlalu, bukan retry membabi-buta.
 */
async function railwayGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data: T; rateLimitRemaining: number | null }> {
  const { token } = railwayConfig();
  const res = await fetch(RAILWAY_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  const rateLimitRemaining = res.headers.get("X-RateLimit-Remaining");
  const retryAfter = Number(res.headers.get("Retry-After") || 0) || 0;
  if (res.status === 429) {
    throw new RailwayApiError(
      "Railway API rate limit exceeded",
      429,
      retryAfter || 60,
      rateLimitRemaining === null ? null : Number(rateLimitRemaining),
    );
  }
  let json: GraphQLResponse<T>;
  try {
    json = (await res.json()) as GraphQLResponse<T>;
  } catch {
    throw new RailwayApiError(
      `Railway API returned non-JSON response (HTTP ${res.status})`,
      res.status,
      retryAfter,
      rateLimitRemaining === null ? null : Number(rateLimitRemaining),
    );
  }
  if (!res.ok || json.errors?.length) {
    const msg =
      json.errors?.map((e) => e.message).join("; ") ||
      `Railway API error (HTTP ${res.status})`;
    throw new RailwayApiError(msg, res.status, retryAfter, rateLimitRemaining === null ? null : Number(rateLimitRemaining));
  }
  if (!json.data) {
    throw new RailwayApiError("Railway API returned no data", res.status, retryAfter, null);
  }
  return {
    data: json.data,
    rateLimitRemaining: rateLimitRemaining === null ? null : Number(rateLimitRemaining),
  };
}

/**
 * Cek apakah hostname tersedia untuk didaftarkan di service ini.
 * Mengembalikan false bila hostname sudah dipakai service lain / tidak
 * valid menurut Railway. Panggil SEBELUM create() supaya error yang
 * diterima user jelas (bukan error generik dari create).
 */
export async function available(
  domain: string,
): Promise<{ available: boolean; message?: string }> {
  const { data } = await railwayGraphql<{
    customDomainAvailable: { available: boolean; message?: string | null };
  }>(
    `query CustomDomainAvailable($domain: String!) {
       customDomainAvailable(domain: $domain) { available message }
     }`,
    { domain },
  );
  return {
    available: data.customDomainAvailable.available,
    message: data.customDomainAvailable.message || undefined,
  };
}

/**
 * Daftarkan hostname sebagai custom domain di service Pages.
 * Mengembalikan status lengkap termasuk dnsRecords (CNAME + TXT) dan
 * verificationToken.
 *
 * PERILAKU GANDA (lihat header file): bila respons create TIDAK membawa
 * status.dnsRecords (laporan forum 2024), fungsi ini otomatis memanggil
 * getStatus(id) sekali untuk mengambilnya — jadi pemanggil selalu
 * mendapat instruksi DNS lengkap atau error yang jelas.
 */
export async function create(domain: string): Promise<{
  status: RailwayDomainStatus;
  verificationToken: string | null;
}> {
  const { projectId, environmentId, serviceId } = railwayConfig();
  const { data } = await railwayGraphql<{
    customDomainCreate: {
      id: string;
      domain?: string | null;
      status?: {
        verified?: boolean | null;
        certificateStatus?: RailwayCertificateStatus | null;
        certificateErrorMessage?: string | null;
        certificateErrorType?: string | null;
        certificateRetryable?: boolean | null;
        dnsRecords?: Array<{
          name?: string | null;
          type?: string | null;
          value?: string | null;
          status?: RailwayDnsRecordStatus | null;
          message?: string | null;
        }> | null;
        cnameCheck?: boolean | null;
      } | null;
      verificationToken?: string | null;
    };
  }>(
    `mutation CustomDomainCreate($input: CustomDomainCreateInput!) {
       customDomainCreate(input: $input) {
         id
         domain
         verificationToken
         status {
           verified
           certificateStatus
           certificateErrorMessage
           certificateErrorType
           certificateRetryable
           cnameCheck
           dnsRecords { name type value status message }
         }
       }
     }`,
    {
      input: { projectId, environmentId, serviceId, domain },
    },
  );

  const created = data.customDomainCreate;
  if (!created?.id) {
    throw new RailwayApiError("Railway customDomainCreate returned no id", 502);
  }

  // Jalur normal (dokumen resmi saat ini): status sudah lengkap.
  if (created.status?.dnsRecords?.length) {
    return {
      status: normalizeStatus(created.id, domain, created.status),
      verificationToken: created.verificationToken ?? null,
    };
  }

  // Jalur laporan forum 2024: create hanya mengembalikan id (+edgeId).
  // Ambil status lengkap lewat query lanjutan.
  const full = await getStatus(created.id);
  return { status: full, verificationToken: created.verificationToken ?? null };
}

/**
 * Baca status terkini satu domain Railway (dipakai worker domain-sync
 * untuk polling: dnsRecords[].status VALID + certificateStatus ISSUED
 * berarti domain AKTIF).
 */
export async function getStatus(id: string): Promise<RailwayDomainStatus> {
  const { projectId } = railwayConfig();
  const { data } = await railwayGraphql<{
    customDomain: {
      id: string;
      domain: string;
      status?: {
        verified?: boolean | null;
        certificateStatus?: RailwayCertificateStatus | null;
        certificateErrorMessage?: string | null;
        certificateErrorType?: string | null;
        certificateRetryable?: boolean | null;
        dnsRecords?: Array<{
          name?: string | null;
          type?: string | null;
          value?: string | null;
          status?: RailwayDnsRecordStatus | null;
          message?: string | null;
        }> | null;
        cnameCheck?: boolean | null;
      } | null;
      verificationToken?: string | null;
    };
  }>(
    `query CustomDomain($id: String!, $projectId: String!) {
       customDomain(id: $id, projectId: $projectId) {
         id
         domain
         verificationToken
         status {
           verified
           certificateStatus
           certificateErrorMessage
           certificateErrorType
           certificateRetryable
           cnameCheck
           dnsRecords { name type value status message }
         }
       }
     }`,
    { id, projectId },
  );
  if (!data.customDomain) {
    throw new RailwayApiError(`Railway custom domain not found: ${id}`, 404);
  }
  return normalizeStatus(
    data.customDomain.id,
    data.customDomain.domain,
    data.customDomain.status,
  );
}

/**
 * Hapus pendaftaran domain dari service Railway. Dipakai saat user
 * menghapus domain (status internal pending_hapus) dan saat worker
 * membersihkan pendaftaran yang ditinggalkan.
 */
export async function remove(id: string): Promise<boolean> {
  const { projectId } = railwayConfig();
  const { data } = await railwayGraphql<{
    customDomainDelete: boolean;
  }>(
    `mutation CustomDomainDelete($id: String!, $projectId: String!) {
       customDomainDelete(id: $id, projectId: $projectId)
     }`,
    { id, projectId },
  );
  return data.customDomainDelete === true;
}

/** Alias penamaan: modul ini diekspor sebagai delete() di dokumen riset. */
export const deleteDomain = remove;

/** Normalisasi bentuk status Railway (banyak field nullable) ke satu tipe. */
function normalizeStatus(
  id: string,
  domain: string,
  s: {
    verified?: boolean | null;
    certificateStatus?: RailwayCertificateStatus | null;
    certificateErrorMessage?: string | null;
    certificateErrorType?: string | null;
    certificateRetryable?: boolean | null;
    dnsRecords?: Array<{
      name?: string | null;
      type?: string | null;
      value?: string | null;
      status?: RailwayDnsRecordStatus | null;
      message?: string | null;
    }> | null;
    cnameCheck?: boolean | null;
  } | null | undefined,
): RailwayDomainStatus {
  return {
    id,
    domain,
    verified: s?.verified ?? false,
    certificateStatus: s?.certificateStatus ?? "PENDING",
    certificateErrorMessage: s?.certificateErrorMessage ?? null,
    certificateErrorType: s?.certificateErrorType ?? null,
    certificateRetryable: s?.certificateRetryable ?? null,
    dnsRecords: (s?.dnsRecords || []).map((r) => ({
      name: r.name || "",
      type: r.type || "",
      value: r.value || "",
      status: r.status || "PENDING",
      message: r.message ?? null,
    })),
    cnameCheck: s?.cnameCheck ?? null,
  };
}
