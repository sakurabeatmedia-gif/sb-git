/**
 * SB Git — tests/cloudflare-free-cap.test.ts
 *
 * Tes pagar biaya Cloudflare for SaaS Free (Worker 3, 2026-12-02).
 * Dijalankan:  cd backend && npx tsx tests/cloudflare-free-cap.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA kredensial asli: global fetch di-stub dengan respons Cloudflare
 * tiruan. Yang diuji:
 *   1. create() di 99/100 hostname -> POST terpanggil sekali, berhasil.
 *   2. create() di 100/100 -> DITOLAK CloudflareFreeLimitError dengan
 *      pesan Indonesia "Batas gratis 100 hostname sudah tercapai",
 *      dan POST TIDAK PERNAH dipanggil (hostname ke-101 tidak dibuat).
 *   3. create() di 101/100 (kelebihan warisan) -> ditolak juga.
 *   4. getUsage() menghitung HANYA pending+active di semua halaman
 *      (deleted/moved tidak dihitung), limit selalu 100.
 *   5. getUsage() kecil: used 12 -> remaining 88, atLimit false.
 *   6. isActive() butuh status DAN ssl.status keduanya active.
 *   7. getQuota() fallback: endpoint quota 404 -> hitung dari list.
 *   8. AUDIT: tidak satu pun fetch keluar dari daftar endpoint gratis
 *      (POST/GET/DELETE custom_hostnames + quota) — tidak ada ACM,
 *      custom certificate, Apex Proxying/BYOIP, atau SSL berbayar.
 */

process.env.CLOUDFLARE_API_TOKEN = "test-token-dummy";
process.env.CLOUDFLARE_ZONE_ID = "test-zone-dummy";
process.env.CLOUDFLARE_SAAS_CNAME_TARGET = "customers.sbmedia.my.id";

import {
  CLOUDFLARE_FREE_HOSTNAME_LIMIT,
  CloudflareFreeLimitError,
  countHostnames,
  create,
  getQuota,
  getUsage,
  isActive,
  type CloudflareCustomHostname,
} from "../src/domains/cloudflare";

/* ------------------------------------------------------------------ */
/* Mock fetch                                                          */
/* ------------------------------------------------------------------ */

type MockResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

function jsonRes(status: number, body: unknown): MockResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function hostnameEntry(id: string, status: string): CloudflareCustomHostname {
  return {
    id,
    hostname: `${id}.example.com`,
    status: status as CloudflareCustomHostname["status"],
    ssl: {
      method: "txt",
      type: "dv",
      status: status === "active" ? "active" : "pending_validation",
    },
  };
}

/** Bangun daftar hostname tiruan: nActive active, nPending pending,
 *  nDeleted deleted, nMoved moved (urutan ini supaya paginasi teruji). */
function buildList(nActive: number, nPending: number, nDeleted: number, nMoved: number): CloudflareCustomHostname[] {
  const out: CloudflareCustomHostname[] = [];
  for (let i = 0; i < nActive; i++) out.push(hostnameEntry(`cf-active-${i}`, "active"));
  for (let i = 0; i < nPending; i++) out.push(hostnameEntry(`cf-pending-${i}`, "pending"));
  for (let i = 0; i < nDeleted; i++) out.push(hostnameEntry(`cf-deleted-${i}`, "deleted"));
  for (let i = 0; i < nMoved; i++) out.push(hostnameEntry(`cf-moved-${i}`, "moved"));
  return out;
}

type Scenario = {
  /** Daftar lengkap hostname tiruan di zona (untuk GET list). */
  list: CloudflareCustomHostname[];
  /** Bila true, GET .../custom_hostnames/quota menjawab 404 (uji fallback). */
  quota404?: boolean;
};

const calls: string[] = [];
let postCalls = 0;
let scenario: Scenario = { list: [] };

function installMock(): void {
  calls.length = 0;
  postCalls = 0;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<unknown> => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    calls.push(`${method} ${url}`);
    const u = new URL(url);
    const path = u.pathname; // /client/v4/zones/<zone>/custom_hostnames...
    if (!path.startsWith("/client/v4/zones/test-zone-dummy/custom_hostnames")) {
      throw new Error(`mock: unexpected Cloudflare path ${path}`);
    }
    if (path.endsWith("/quota") && method === "GET") {
      if (scenario.quota404) {
        return jsonRes(404, {
          success: false,
          errors: [{ code: 1000, message: "not found" }],
          messages: [],
          result: null,
        });
      }
      return jsonRes(200, {
        success: true,
        errors: [],
        messages: [],
        result: { used: scenario.list.length, allocated: 100, hard_cap: 50000 },
      });
    }
    if (method === "GET" && !path.split("/").pop()?.startsWith("cf-")) {
      // GET list (dengan ?per_page=&page=) — halaman dipotong dari scenario.list.
      const perPage = Number(u.searchParams.get("per_page") || "100");
      const page = Number(u.searchParams.get("page") || "1");
      const slice = scenario.list.slice((page - 1) * perPage, page * perPage);
      return jsonRes(200, {
        success: true,
        errors: [],
        messages: [],
        result: slice,
        result_info: {
          page,
          per_page: perPage,
          total_count: scenario.list.length,
          count: slice.length,
        },
      });
    }
    if (method === "POST") {
      postCalls++;
      const body = JSON.parse(String(init?.body || "{}")) as { hostname: string };
      return jsonRes(200, {
        success: true,
        errors: [],
        messages: [],
        result: hostnameEntry("cf-new-1", "pending"),
      });
    }
    throw new Error(`mock: unhandled ${method} ${url}`);
  }) as typeof fetch;
}

/* ------------------------------------------------------------------ */
/* Tes                                                                 */
/* ------------------------------------------------------------------ */

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, extra = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function main(): Promise<void> {
  installMock();
  check("limit gratis = 100", CLOUDFLARE_FREE_HOSTNAME_LIMIT === 100);

  // 1. create() di 99/100 -> POST sekali, berhasil.
  scenario = { list: buildList(99, 0, 0, 0) };
  calls.length = 0;
  postCalls = 0;
  const created = await create("baru.example.com");
  check("1. create di 99/100 berhasil", created.id === "cf-new-1");
  check("1. POST terpanggil tepat 1x", postCalls === 1, `postCalls=${postCalls}`);
  check("1. GET list dulu baru POST", calls[0].startsWith("GET") && calls[1].startsWith("POST"), calls.join(" | "));

  // 2. create() di 100/100 -> ditolak, POST tidak pernah dipanggil.
  scenario = { list: buildList(100, 0, 0, 0) };
  calls.length = 0;
  postCalls = 0;
  let err2: unknown = null;
  try {
    await create("ke101.example.com");
  } catch (e) {
    err2 = e;
  }
  check("2. create di 100/100 ditolak", err2 instanceof CloudflareFreeLimitError);
  check(
    "2. pesan Indonesia menyebut batas 100",
    err2 instanceof Error && err2.message.includes("Batas gratis 100 hostname sudah tercapai"),
    err2 instanceof Error ? err2.message : String(err2),
  );
  check(
    "2. POST TIDAK PERNAH dipanggil (hostname ke-101 tidak dibuat)",
    postCalls === 0,
    `postCalls=${postCalls}`,
  );
  check("2. hanya GET list yang terpanggil", calls.length === 1 && calls[0].startsWith("GET"), calls.join(" | "));
  if (err2 instanceof CloudflareFreeLimitError) {
    check("2. error membawa used=100, limit=100", err2.used === 100 && err2.limit === 100);
  }

  // 3. create() di 101/100 (kelebihan warisan) -> ditolak juga.
  scenario = { list: buildList(101, 0, 0, 0) };
  postCalls = 0;
  let err3: unknown = null;
  try {
    await create("ke102.example.com");
  } catch (e) {
    err3 = e;
  }
  check("3. create di 101/100 ditolak", err3 instanceof CloudflareFreeLimitError);
  check("3. POST tetap 0x saat sudah kelebihan", postCalls === 0, `postCalls=${postCalls}`);

  // 4. getUsage() lintas halaman: hanya pending+active dihitung.
  //    150 active + 50 pending + 30 deleted + 20 moved = 250 baris.
  scenario = { list: buildList(150, 50, 30, 20) };
  calls.length = 0;
  const usageBig = await getUsage();
  check("4. used hanya pending+active (200, bukan 250)", usageBig.used === 200, `used=${usageBig.used}`);
  check("4. limit 100", usageBig.limit === 100);
  check("4. remaining 0 saat di atas batas", usageBig.remaining === 0);
  check("4. atLimit true", usageBig.atLimit === true);
  check("4. paginasi 3 halaman (100+100+50)", calls.filter((c) => c.startsWith("GET")).length === 3, calls.join(" | "));

  // 5. getUsage() kecil.
  scenario = { list: buildList(10, 2, 0, 0) };
  const usageSmall = await getUsage();
  check("5. used=12", usageSmall.used === 12, `used=${usageSmall.used}`);
  check("5. remaining=88", usageSmall.remaining === 88);
  check("5. atLimit false", usageSmall.atLimit === false);

  // 5b. countHostnames() langsung.
  scenario = { list: buildList(5, 5, 5, 5) };
  check("5b. countHostnames mengabaikan deleted/moved", (await countHostnames()) === 10);

  // 6. isActive() butuh KEDUA status active.
  const bothActive = hostnameEntry("x", "active");
  check("6. status+ssl active -> aktif", isActive(bothActive) === true);
  const sslPending: CloudflareCustomHostname = {
    ...bothActive,
    ssl: { method: "txt", type: "dv", status: "pending_validation" },
  };
  check("6. status active + ssl pending_validation -> TIDAK aktif", isActive(sslPending) === false);
  const statusPending: CloudflareCustomHostname = {
    ...hostnameEntry("y", "pending"),
    ssl: { method: "txt", type: "dv", status: "active" },
  };
  check("6. status pending + ssl active -> TIDAK aktif", isActive(statusPending) === false);

  // 7. getQuota() fallback saat endpoint quota 404.
  scenario = { list: buildList(7, 0, 0, 0), quota404: true };
  const q = await getQuota();
  check("7. fallback quota: used dari total_count list (=7)", q.used === 7, `used=${q.used}`);
  check("7. fallback quota: allocated 100", q.allocated === 100);
  check("7. fallback quota: hard_cap 50000", q.hard_cap === 50000);

  // 8. AUDIT: semua fetch hanya ke endpoint gratis custom_hostnames/quota.
  const allowed = /^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/[^/]+\/custom_hostnames(\/quota|\/[^/]+)?(\?.*)?$/;
  const bad = calls.filter((c) => {
    const url = c.split(" ")[1];
    return !allowed.test(url);
  });
  check("8. tidak ada panggilan di luar endpoint gratis", bad.length === 0, bad.join(", "));
  const paidHints = ["acm", "certificate", "byoip", "apex", "custom_cert"];
  const paidHit = calls.filter((c) => paidHints.some((h) => c.toLowerCase().includes(h)));
  check("8. tidak ada jejak fitur berbayar (ACM/cert/BYOIP/apex)", paidHit.length === 0, paidHit.join(", "));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
