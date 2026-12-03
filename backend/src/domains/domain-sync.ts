/**
 * SB Git — domains/domain-sync.ts
 *
 * Worker polling status domain custom (desain: domain-sync.md, riset §7.1).
 * Menjaga `custom_domains.status` tetap sinkron dengan kenyataan di
 * provider (Railway / Cloudflare). Tanpa worker, domain yang sudah
 * dipasang DNS-nya oleh user akan selamanya stuck di `belum_terverifikasi`.
 *
 * - Siklus tiap 5 menit (setInterval di proses backend, sekali per proses
 *   via startDomainSync() dari main() — BUKAN dari buildApp()).
 * - Backoff per domain: berubah -> +1 menit; tidak berubah -> +5 lalu +15
 *   menit (maks); error provider -> +15 menit, check_failures +1.
 * - Final (aktif/gagal) tidak dijadwalkan lagi (next_check_at = NULL).
 * - Maks 20 baris per siklus; jeda 250 ms antar panggilan provider yang sama.
 * - 429: hentikan SEMUA polling provider itu untuk siklus ini, tunda
 *   domain yang belum dicek sampai Retry-After berlalu. Jangan retry
 *   membabi-buta.
 * - Advisory lock Postgres 727271: bila backend berjalan >1 replica,
 *   hanya satu worker yang polling tiap siklus.
 * - Pembersihan: pendaftaran `belum_terverifikasi` yang ditinggalkan user
 *   >30 hari dihapus (hemat kuota Cloudflare — hostname pending ikut
 *   dihitung; hemat slot Railway). Sekali sehari.
 * - Alarm slot Railway: sisa <= 5 -> WARN tiap siklus + audit sekali/hari;
 *   sisa 0 -> ERROR + audit. Kuota Cloudflare dicek 1x/jam.
 *
 * Yang TIDAK dilakukan worker: mendaftarkan domain baru (tugas route
 * POST), memasang DNS user (tidak bisa diotomasi), menerbitkan sertifikat
 * (otomatis oleh provider).
 */
import type { PoolClient } from "pg";
import { pool } from "../db";
import { audit, errMessage } from "../util";
import * as railway from "./railway";
import * as cloudflare from "./cloudflare";

const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const MAX_PER_CYCLE = 20;
const STALE_PENDING_DAYS = 30;
const ADVISORY_LOCK_KEY = 727271; // domain-sync, satu worker aktif
const CALL_GAP_MS = 250;
const RAILWAY_DOMAIN_LIMIT = Number(process.env.RAILWAY_DOMAIN_LIMIT || 20);
const RAILWAY_SLOT_ALARM = 5;

/** Status DB yang belum final dan masih perlu dipolling. */
const SYNCABLE_STATUSES = ["belum_terverifikasi", "menunggu_sertifikat", "pending_hapus"];

type DbStatus = "belum_terverifikasi" | "menunggu_sertifikat" | "aktif" | "gagal" | "pending_hapus";

type DomainRow = {
  id: string;
  hostname: string;
  provider: string;
  provider_id: string | null;
  status: DbStatus;
  status_detail: unknown;
  check_failures: number;
};

let lastCleanupAt = 0;
let lastQuotaCheckAt = 0;
let lastSlotAlarmAt = 0;
let lastCfLimitAlarmAt = 0;

/* ------------------------------------------------------------------ */
/* Kesehatan worker (GAP-7, audit domain 2026-12-03)                  */
/* ------------------------------------------------------------------ */

/**
 * Status kesehatan domain-sync — supaya operator tahu sync MATI sebelum
 * user melapor (sebelumnya: tanpa token, worker diam-diam nonaktif
 * hanya dengan console.warn). Diekspos di GET /health (field
 * domain_sync) + GET /api/v1/admin/domain-sync/status. Tidak ada nilai
 * token di sini — hanya boolean "terpasang/tidak".
 */
export interface DomainSyncHealth {
  /** Worker berjalan (startDomainSync dipanggil + minimal satu token ada). */
  enabled: boolean;
  /** Minimal satu token provider terpasang. */
  configured: boolean;
  railway_token: boolean;
  cloudflare_token: boolean;
  started_at: string | null;
  last_cycle_at: string | null;
  last_cycle_ok: boolean | null;
  last_cycle_error: string | null;
  cycles: number;
  /** Domain yang masih menunggu polling (null bila DB tidak bisa dibaca). */
  pending: number | null;
  railway_domain_limit: number;
  /** "env" = diset operator; "default" = asumsi Pro 20 (GAP-8). */
  railway_domain_limit_source: "env" | "default";
}

const syncHealth: Omit<DomainSyncHealth, "pending"> = {
  enabled: false,
  configured: false,
  railway_token: false,
  cloudflare_token: false,
  started_at: null,
  last_cycle_at: null,
  last_cycle_ok: null,
  last_cycle_error: null,
  cycles: 0,
  railway_domain_limit: RAILWAY_DOMAIN_LIMIT,
  railway_domain_limit_source: process.env.RAILWAY_DOMAIN_LIMIT ? "env" : "default",
};

export async function getDomainSyncStatus(): Promise<DomainSyncHealth> {
  let pending: number | null = null;
  try {
    const r = await pool.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM custom_domains WHERE status = ANY($1)",
      [SYNCABLE_STATUSES],
    );
    pending = r.rows[0]?.n ?? 0;
  } catch {
    pending = null;
  }
  return {
    ...syncHealth,
    railway_token: !!process.env.RAILWAY_API_TOKEN,
    cloudflare_token: !!process.env.CLOUDFLARE_API_TOKEN,
    pending,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Pemetaan status provider -> status UI (riset §7.2)                  */
/* ------------------------------------------------------------------ */

/** Railway: DNS belum VALID -> belum_terverifikasi; VALID + sertifikat PENDING -> menunggu_sertifikat; ISSUED -> aktif; FAILED -> gagal. */
export function mapRailwayStatus(s: railway.RailwayDomainStatus): {
  status: DbStatus;
  errorMessage: string | null;
} {
  if (s.certificateStatus === "FAILED") {
    const msg = s.certificateErrorMessage || "Railway gagal menerbitkan sertifikat";
    return {
      status: "gagal",
      errorMessage: s.certificateErrorType ? `${msg} (${s.certificateErrorType})` : msg,
    };
  }
  const dnsPending = s.dnsRecords.some((r) => r.status !== "VALID");
  if (dnsPending || !s.verified) {
    return { status: "belum_terverifikasi", errorMessage: null };
  }
  if (s.certificateStatus === "ISSUED") {
    return { status: "aktif", errorMessage: null };
  }
  return { status: "menunggu_sertifikat", errorMessage: null };
}

/** Cloudflare: AKTIF hanya bila status DAN ssl.status keduanya active (riset §4.2). */
export function mapCloudflareStatus(h: cloudflare.CloudflareCustomHostname): {
  status: DbStatus;
  errorMessage: string | null;
} {
  if (h.errors?.length) {
    return { status: "gagal", errorMessage: h.errors.join("; ") };
  }
  if (h.status === "active" && h.ssl.status === "active") {
    return { status: "aktif", errorMessage: null };
  }
  if (h.status === "active" && h.ssl.status === "expired") {
    return { status: "gagal", errorMessage: "Sertifikat kedaluwarsa dan gagal diperbarui" };
  }
  if (h.status === "active") {
    return { status: "menunggu_sertifikat", errorMessage: null };
  }
  return { status: "belum_terverifikasi", errorMessage: null };
}

/* ------------------------------------------------------------------ */
/* Siklus                                                             */
/* ------------------------------------------------------------------ */

export function startDomainSync(): NodeJS.Timeout | null {
  syncHealth.configured = !!(process.env.RAILWAY_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN);
  syncHealth.railway_token = !!process.env.RAILWAY_API_TOKEN;
  syncHealth.cloudflare_token = !!process.env.CLOUDFLARE_API_TOKEN;
  // GAP-8: angka limit default 20 mengasumsikan Pro. Bila proyek masih
  // Hobby (2/service), set RAILWAY_DOMAIN_LIMIT=2 — kalau tidak, alarm
  // slot + pickProvider memakai angka yang salah. Peringatan ini dicetak
  // di setiap start service aplikasi, juga bila token belum ada (batas
  // ini dipakai route POST begitu token dipasang).
  if (!process.env.RAILWAY_DOMAIN_LIMIT) {
    // eslint-disable-next-line no-console
    console.warn("[domain-sync] RAILWAY_DOMAIN_LIMIT not set — assuming 20 (Pro). If this project is still on Hobby, set RAILWAY_DOMAIN_LIMIT=2 in the app service variables.");
  }
  if (!syncHealth.configured) {
    // GAP-7: jangan diam-diam mati — peringatan ini + GET /health
    // (domain_sync.configured=false) adalah satu-satunya sinyal operator.
    // eslint-disable-next-line no-console
    console.warn("[domain-sync] no provider token configured — domain sync disabled (domains stuck in belum_terverifikasi until a token is set; see GET /health -> domain_sync)");
    return null;
  }
  syncHealth.enabled = true;
  syncHealth.started_at = new Date().toISOString();
  // eslint-disable-next-line no-console
  console.log("[domain-sync] starting, interval 5m");
  // Jalankan sekali langsung saat start (supaya domain yang menunggu
  // tidak harus menunggu 5 menit pertama), lalu tiap interval.
  void runCycle().catch((e) => console.error("[domain-sync]", e));
  return setInterval(() => {
    void runCycle().catch((e) => console.error("[domain-sync]", e));
  }, SYNC_INTERVAL_MS);
}

/** Satu siklus penuh. Diekspor supaya bisa dipanggil dari tes. */
export async function runCycle(): Promise<void> {
  const client = await pool.connect();
  try {
    const locked = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [ADVISORY_LOCK_KEY]);
    if (!locked.rows[0]?.ok) return; // instance lain sedang sync
    try {
      await syncDueDomains(client);
      await cleanupStalePending(client);
      await checkQuotas(client);
      syncHealth.last_cycle_at = new Date().toISOString();
      syncHealth.last_cycle_ok = true;
      syncHealth.last_cycle_error = null;
      syncHealth.cycles++;
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
    }
  } catch (e) {
    syncHealth.last_cycle_at = new Date().toISOString();
    syncHealth.last_cycle_ok = false;
    syncHealth.last_cycle_error = errMessage(e);
    throw e;
  } finally {
    client.release();
  }
}

async function syncDueDomains(client: PoolClient): Promise<void> {
  const { rows } = await client.query<DomainRow>(
    `SELECT id, hostname, provider, provider_id, status, status_detail, check_failures
     FROM custom_domains
     WHERE status = ANY($1) AND (next_check_at IS NULL OR next_check_at <= NOW())
     ORDER BY next_check_at ASC NULLS FIRST
     LIMIT $2`,
    [SYNCABLE_STATUSES, MAX_PER_CYCLE],
  );
  let railwayBlockedUntil = 0;
  let cloudflareBlockedUntil = 0;
  let calls = 0;
  for (const row of rows) {
    const now = Date.now();
    if (row.provider === "railway" && now < railwayBlockedUntil) {
      await postpone(client, row.id, Math.ceil((railwayBlockedUntil - now) / 1000));
      continue;
    }
    if (row.provider === "cloudflare" && now < cloudflareBlockedUntil) {
      await postpone(client, row.id, Math.ceil((cloudflareBlockedUntil - now) / 1000));
      continue;
    }
    if (calls > 0) await sleep(CALL_GAP_MS);
    calls++;
    try {
      if (row.status === "pending_hapus") {
        await finishDelete(client, row);
        continue;
      }
      if (row.provider === "railway") {
        await syncOneRailway(client, row);
      } else if (row.provider === "cloudflare") {
        await syncOneCloudflare(client, row);
      } else {
        await markFailed(client, row, `Provider tidak dikenal: ${row.provider}`);
      }
    } catch (e) {
      // 429: hentikan SEMUA polling provider itu untuk siklus ini.
      const retryAfter = retryAfterOf(e);
      if (retryAfter !== null) {
        const until = Date.now() + retryAfter * 1000;
        if (row.provider === "railway") railwayBlockedUntil = until;
        else cloudflareBlockedUntil = until;
        // eslint-disable-next-line no-console
        console.warn(`[domain-sync] ${row.provider} rate limited, pausing ${retryAfter}s`);
      }
      await markCheckFailed(client, row, e);
    }
  }
}

/** Berapa detik harus menunggu menurut error ini; null bila bukan 429. */
function retryAfterOf(e: unknown): number | null {
  if (e instanceof railway.RailwayApiError && e.status === 429) {
    return e.retryAfterSeconds || 60;
  }
  if (e instanceof cloudflare.CloudflareApiError && e.status === 429) {
    return 60;
  }
  return null;
}

async function syncOneRailway(client: PoolClient, row: DomainRow): Promise<void> {
  if (!row.provider_id) {
    await markFailed(client, row, "Domain tidak terdaftar di Railway (provider_id kosong). Daftarkan ulang.");
    return;
  }
  let s: railway.RailwayDomainStatus;
  try {
    s = await railway.getStatus(row.provider_id);
  } catch (e) {
    if (e instanceof railway.RailwayApiError && e.status === 404) {
      await markFailed(
        client,
        row,
        "Domain tidak ditemukan lagi di Railway (mungkin dihapus manual di dashboard). Daftarkan ulang.",
      );
      return;
    }
    throw e;
  }
  const mapped = mapRailwayStatus(s);
  await applyStatus(client, row, mapped.status, s as unknown as Record<string, unknown>, mapped.errorMessage);
}

async function syncOneCloudflare(client: PoolClient, row: DomainRow): Promise<void> {
  if (!row.provider_id) {
    await markFailed(client, row, "Domain tidak terdaftar di Cloudflare (provider_id kosong). Daftarkan ulang.");
    return;
  }
  const h = await cloudflare.getStatus(row.provider_id);
  const mapped = mapCloudflareStatus(h);
  await applyStatus(client, row, mapped.status, h as unknown as Record<string, unknown>, mapped.errorMessage);
}

/** Selesaikan penghapusan pending_hapus: hapus di provider, lalu hapus baris DB. */
async function finishDelete(client: PoolClient, row: DomainRow): Promise<void> {
  if (!row.provider_id) {
    await client.query("DELETE FROM custom_domains WHERE id=$1", [row.id]);
    return;
  }
  try {
    if (row.provider === "railway") {
      await railway.remove(row.provider_id);
    } else if (row.provider === "cloudflare") {
      await cloudflare.remove(row.provider_id);
    }
  } catch (e) {
    // 404 di provider = sudah tidak ada; anggap berhasil dan lanjut hapus baris.
    const status = (e as { status?: number }).status;
    if (status !== 404) throw e;
  }
  await client.query("DELETE FROM custom_domains WHERE id=$1", [row.id]);
  await audit(null, "domain.remove", null, { hostname: row.hostname, provider: row.provider });
}

/** Tulis status baru + backoff. Status final (aktif/gagal) tidak dijadwalkan lagi. */
async function applyStatus(
  client: PoolClient,
  row: DomainRow,
  next: DbStatus,
  detail: Record<string, unknown>,
  errorMessage: string | null,
): Promise<void> {
  const changed =
    next !== row.status || JSON.stringify(detail) !== JSON.stringify(row.status_detail ?? {});
  const failures = changed ? 0 : row.check_failures + 1;
  const final = next === "aktif" || next === "gagal";
  const nextCheck = final
    ? null
    : changed
      ? "NOW() + INTERVAL '1 minute'"
      : failures <= 1
        ? "NOW() + INTERVAL '5 minutes'"
        : "NOW() + INTERVAL '15 minutes'";
  await client.query(
    `UPDATE custom_domains
     SET status=$2, status_detail=$3, error_message=$4, updated_at=NOW(),
         last_checked_at=NOW(), check_failures=$5,
         next_check_at=${nextCheck === null ? "NULL" : nextCheck}
     WHERE id=$1`,
    [row.id, next, JSON.stringify(detail), final ? errorMessage : null, failures],
  );
}

async function markFailed(client: PoolClient, row: DomainRow, message: string): Promise<void> {
  await client.query(
    `UPDATE custom_domains
     SET status='gagal', error_message=$2, updated_at=NOW(),
         last_checked_at=NOW(), check_failures=check_failures+1, next_check_at=NULL
     WHERE id=$1`,
    [row.id, message],
  );
}

/** Error provider saat memeriksa satu domain: failures +1, tunda 15 menit, lanjut domain berikut. */
async function markCheckFailed(client: PoolClient, row: DomainRow, e: unknown): Promise<void> {
  // eslint-disable-next-line no-console
  console.error(`[domain-sync] check failed for ${row.hostname}:`, errMessage(e));
  await client.query(
    `UPDATE custom_domains
     SET updated_at=NOW(), last_checked_at=NOW(), check_failures=check_failures+1,
         next_check_at=NOW() + INTERVAL '15 minutes'
     WHERE id=$1`,
    [row.id],
  );
}

/** Tunda pemeriksaan domain ini N detik (dipakai saat provider kena 429). */
async function postpone(client: PoolClient, id: string, seconds: number): Promise<void> {
  await client.query(
    "UPDATE custom_domains SET next_check_at = NOW() + ($2 || ' seconds')::interval WHERE id=$1",
    [id, String(Math.max(seconds, 1))],
  );
}

/* ------------------------------------------------------------------ */
/* Pembersihan >30 hari + alarm kuota                                  */
/* ------------------------------------------------------------------ */

async function cleanupStalePending(client: PoolClient): Promise<void> {
  const now = Date.now();
  if (now - lastCleanupAt < 24 * 60 * 60 * 1000) return;
  lastCleanupAt = now;
  const { rows } = await client.query<DomainRow>(
    `SELECT id, hostname, provider, provider_id, status, status_detail, check_failures
     FROM custom_domains
     WHERE status='belum_terverifikasi' AND created_at < NOW() - ($1 || ' days')::interval`,
    [String(STALE_PENDING_DAYS)],
  );
  let cleaned = 0;
  for (const row of rows) {
    try {
      if (row.provider_id) {
        if (row.provider === "railway") await railway.remove(row.provider_id);
        else if (row.provider === "cloudflare") await cloudflare.remove(row.provider_id);
      }
    } catch {
      // Abaikan error provider saat bersih-bersih (404 = sudah tidak ada).
    }
    await client.query("DELETE FROM custom_domains WHERE id=$1", [row.id]);
    cleaned++;
  }
  if (cleaned > 0) {
    // eslint-disable-next-line no-console
    console.log(`[domain-sync] cleaned up ${cleaned} stale pending domain(s) older than ${STALE_PENDING_DAYS} days`);
    await audit(null, "domain.cleanup", null, { cleaned, older_than_days: STALE_PENDING_DAYS });
  }
}

async function checkQuotas(client: PoolClient): Promise<void> {
  // Slot Railway: hitung dari DB (semua status kecuali gagal memakai slot).
  const used = await client.query<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM custom_domains WHERE provider='railway' AND status <> 'gagal'",
  );
  const remaining = RAILWAY_DOMAIN_LIMIT - (used.rows[0]?.n || 0);
  const now = Date.now();
  if (remaining <= RAILWAY_SLOT_ALARM && now - lastSlotAlarmAt > 24 * 60 * 60 * 1000) {
    lastSlotAlarmAt = now;
    // eslint-disable-next-line no-console
    console.warn(`[domain-sync] Railway domain slots low: ${remaining} remaining of ${RAILWAY_DOMAIN_LIMIT}`);
    await audit(null, "domain.railway_slots_low", null, {
      remaining,
      limit: RAILWAY_DOMAIN_LIMIT,
    });
  }
  if (remaining <= 0) {
    // eslint-disable-next-line no-console
    console.error("[domain-sync] Railway domain quota exhausted — jalur C (Railway) mati untuk domain baru");
  }

  // Kuota Cloudflare: cukup 1x/jam. Pagar biaya ada di
  // cloudflare.create() (menolak hostname ke-101 sebelum POST, jadi
  // tagihan $0,10/hostname/bulan tidak pernah terjadi); di sini hanya
  // alarm + audit supaya operator tahu pendaftaran baru sedang diblokir.
  if (now - lastQuotaCheckAt < 60 * 60 * 1000) return;
  lastQuotaCheckAt = now;
  if (!process.env.CLOUDFLARE_API_TOKEN) return;
  try {
    const q = await cloudflare.getUsage();
    if (q.atLimit) {
      // eslint-disable-next-line no-console
      console.error(
        `[domain-sync] Cloudflare free hostname limit reached (${q.used}/${q.limit}) — pendaftaran domain custom baru via Cloudflare diblokir kode, tidak ada tagihan`,
      );
      if (now - lastCfLimitAlarmAt > 24 * 60 * 60 * 1000) {
        lastCfLimitAlarmAt = now;
        await audit(null, "domain.cloudflare_free_limit_reached", null, {
          used: q.used,
          limit: q.limit,
        });
      }
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("[domain-sync] Cloudflare quota check failed:", errMessage(e));
  }
}
