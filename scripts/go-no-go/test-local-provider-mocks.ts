/**
 * Uji go/no-go #2 + #5 — LOGIKA LOKAL DENGAN MOCK (tanpa kredensial).
 * Menguji modul provider ASLI (backend/src/domains/railway.ts,
 * cloudflare.ts, domain-sync.ts) dengan global fetch yang di-mock,
 * jadi TIDAK ADA panggilan ke Railway / Cloudflare sama sekali.
 *
 * Yang diuji:
 *  #2: create() jalur normal (dnsRecords langsung) vs jalur forum-2024
 *      (hanya id -> query lanjutan otomatis); error 429 (Retry-After
 *      tersampaikan); available() false; getStatus sertifikat FAILED.
 *  #5: pemetaan status dua lapis Cloudflare (status vs ssl.status) —
 *      AKTIF hanya bila keduanya active; errors[] -> gagal verbatim;
 *      getQuota() 404 -> fallback total_count; ssl expired -> gagal.
 *  +: mapRailwayStatus matrix; startDomainSync() tanpa token -> null
 *     (no-op, bukan crash); siteNotFoundHtml escape XSS.
 *
 * Jalankan:  ./node_modules/.bin/tsx scripts/go-no-go/test-local-provider-mocks.ts
 *            (dari root repo sb-git; butuh backend/node_modules terinstal)
 * Exit: 0 = semua kasus LULUS, 1 = ada yang GAGAL.
 * CATATAN: ini TIDAK membuktikan API live. Uji live #2/#5 tetap
 * TERBLOKIR sampai token + ID diberikan (lihat test-2/test-5-*.sh).
 */
process.env.RAILWAY_API_TOKEN = "dummy";
process.env.RAILWAY_PROJECT_ID = "proj-test";
process.env.RAILWAY_ENVIRONMENT_ID = "env-test";
process.env.RAILWAY_SERVICE_ID = "svc-test";
process.env.CLOUDFLARE_API_TOKEN = "dummy";
process.env.CLOUDFLARE_ZONE_ID = "zone-test";
process.env.CLOUDFLARE_SAAS_CNAME_TARGET = "customers.sbmedia.my.id";
process.env.SBGIT_EDGE_SECRET = "test-edge-secret-gonogo-2026-12-02";
process.env.ALLOW_INSECURE_DEFAULTS = "true";
process.env.DATABASE_URL = "postgres://gonogo:gonogo-test-pw@127.0.0.1:5432/sbgit_gonogo";

import * as railway from "../../backend/src/domains/railway";
import * as cloudflare from "../../backend/src/domains/cloudflare";
import { mapRailwayStatus, mapCloudflareStatus, startDomainSync } from "../../backend/src/domains/domain-sync";
import { isAppHost, siteNotFoundHtml } from "../../backend/src/domains/host";
import { isApex } from "../../backend/src/routes/domains";

/* ---------------- mock fetch ---------------- */
type MockResp = { status: number; headers?: Record<string, string>; json: unknown };
let scenario = "";
let fetchCalls = 0;
const calls: string[] = [];

function resp(status: number, json: unknown, headers: Record<string, string> = {}): MockResp {
  return { status, headers, json };
}

function mockFetch(url: string, init?: { body?: string }): Promise<MockResp> {
  fetchCalls++;
  const body = init?.body ? (JSON.parse(init.body as string) as { query?: string }) : {};
  const q = body.query || "";
  calls.push(`${url} :: ${q.slice(0, 60)}`);
  if (url.includes("backboard.railway.com")) {
    if (scenario === "railway-429") {
      return Promise.resolve(resp(429, { errors: [{ message: "rate limited" }] }, { "Retry-After": "120", "X-RateLimit-Remaining": "0" }));
    }
    if (q.includes("customDomainAvailable")) {
      return Promise.resolve(resp(200, { data: { customDomainAvailable: { available: false, message: "Domain already in use by another service" } } }));
    }
    if (q.includes("customDomainCreate")) {
      if (scenario === "railway-create-minimal") {
        return Promise.resolve(resp(200, { data: { customDomainCreate: { id: "cd-minimal", domain: "uji-railway.sbmedia.my.id" } } }));
      }
      return Promise.resolve(resp(200, {
        data: { customDomainCreate: { id: "cd-full", domain: "uji-railway.sbmedia.my.id", verificationToken: "tok-abc",
          status: { verified: false, certificateStatus: "PENDING", cnameCheck: false,
            dnsRecords: [{ name: "_railway-verify", type: "TXT", value: "tok-abc", status: "PENDING", message: null }] } } },
      }));
    }
    if (q.includes("customDomain(")) {
      if (scenario === "railway-create-minimal") {
        return Promise.resolve(resp(200, {
          data: { customDomain: { id: "cd-minimal", domain: "uji-railway.sbmedia.my.id", verificationToken: "tok-abc",
            status: { verified: false, certificateStatus: "PENDING", cnameCheck: false,
              dnsRecords: [{ name: "_railway-verify", type: "TXT", value: "tok-abc", status: "PENDING", message: null }] } } },
        }));
      }
      if (scenario === "railway-cert-failed") {
        return Promise.resolve(resp(200, {
          data: { customDomain: { id: "cd-x", domain: "uji-railway.sbmedia.my.id", verificationToken: null,
            status: { verified: true, certificateStatus: "FAILED", certificateErrorMessage: "DNS validation failed", certificateErrorType: "DNS_ERROR", certificateRetryable: true, dnsRecords: [{ name: "@", type: "CNAME", value: "x.up.railway.app", status: "VALID", message: null }] } } },
        }));
      }
      return Promise.resolve(resp(200, { data: { customDomain: null } }));
    }
  }
  if (url.includes("api.cloudflare.com")) {
    if (scenario === "cf-401") {
      return Promise.resolve(resp(401, { success: false, errors: [{ code: 9109, message: "Invalid access token" }], messages: [], result: null }));
    }
    if (url.endsWith("/custom_hostnames") && init?.body) {
      return Promise.resolve(resp(200, { success: true, errors: [], messages: [],
        result: { id: "ch-1", hostname: "uji-domain.sbmedia.my.id", status: "pending",
          ssl: { method: "txt", type: "dv", status: "pending_validation", txt_name: "_cf-custom-hostname.uji-domain", txt_value: "abc-123" } } }));
    }
    if (url.includes("/custom_hostnames/ch-1")) {
      if (scenario === "cf-active-active") {
        return Promise.resolve(resp(200, { success: true, errors: [], messages: [],
          result: { id: "ch-1", hostname: "uji-domain.sbmedia.my.id", status: "active", ssl: { method: "txt", type: "dv", status: "active" } } }));
      }
      if (scenario === "cf-active-pending") {
        return Promise.resolve(resp(200, { success: true, errors: [], messages: [],
          result: { id: "ch-1", hostname: "uji-domain.sbmedia.my.id", status: "active", ssl: { method: "txt", type: "dv", status: "pending_validation" } } }));
      }
      if (scenario === "cf-errors") {
        return Promise.resolve(resp(200, { success: true, errors: [], messages: [],
          result: { id: "ch-1", hostname: "uji-domain.sbmedia.my.id", status: "pending", errors: ["uji-domain.sbmedia.my.id does not CNAME to this zone"], ssl: { method: "txt", type: "dv", status: "pending_validation" } } }));
      }
      return Promise.resolve(resp(200, { success: true, errors: [], messages: [],
        result: { id: "ch-1", hostname: "uji-domain.sbmedia.my.id", status: "pending", ssl: { method: "txt", type: "dv", status: "pending_validation" } } }));
    }
    if (url.includes("/custom_hostnames/quota")) {
      return Promise.resolve(resp(404, { success: false, errors: [{ code: 7000, message: "No route for that URI" }], messages: [], result: null }));
    }
    if (url.includes("/custom_hostnames?per_page=1")) {
      return Promise.resolve(resp(200, { success: true, errors: [], messages: [], result: [],
        result_info: { page: 1, per_page: 1, total_count: 37, count: 1 } }));
    }
  }
  return Promise.reject(new Error(`mock fetch: URL tak dikenal: ${url}`));
}

// Pasang mock sebagai global fetch (modul memanggil fetch global).
(globalThis as unknown as { fetch: unknown }).fetch = (async (url: string, init?: Record<string, unknown>) => {
  const m = await mockFetch(url, init as { body?: string });
  return {
    status: m.status,
    ok: m.status >= 200 && m.status < 300,
    headers: { get: (n: string) => m.headers?.[n] ?? m.headers?.[Object.keys(m.headers || {}).find((k) => k.toLowerCase() === n.toLowerCase()) || ""] ?? null },
    json: async () => m.json,
  };
}) as typeof fetch;

/* ---------------- harness ---------------- */
let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra = "") {
  if (cond) { console.log(`PASS  ${name}`); pass++; }
  else { console.log(`FAIL  ${name} ${extra}`); fail++; }
}
async function throws(name: string, fn: () => Promise<unknown>, check?: (e: unknown) => boolean) {
  try { await fn(); ok(name, false, "(tidak melempar)"); }
  catch (e) { ok(name, check ? check(e) : true, e instanceof Error ? e.message : String(e)); }
}

async function main() {
  // M0: startDomainSync tanpa token -> null (no-op).
  delete process.env.RAILWAY_API_TOKEN;
  delete process.env.CLOUDFLARE_API_TOKEN;
  ok("M0 startDomainSync tanpa token -> null (sync nonaktif, bukan crash)", startDomainSync() === null);
  process.env.RAILWAY_API_TOKEN = "dummy";
  process.env.CLOUDFLARE_API_TOKEN = "dummy";

  // #2-A: create jalur normal — dnsRecords langsung, 1 panggilan.
  scenario = "railway-create-full"; fetchCalls = 0;
  const full = await railway.create("uji-railway.sbmedia.my.id");
  ok("#2-A create langsung berisi dnsRecords (1 record TXT)", full.status.dnsRecords.length === 1 && full.status.dnsRecords[0].type === "TXT");
  ok("#2-A create langsung berisi verificationToken", full.verificationToken === "tok-abc");
  ok("#2-A create normal hanya 1 panggilan GraphQL", fetchCalls === 1);

  // #2-B: create jalur forum-2024 — hanya id -> query lanjutan otomatis.
  scenario = "railway-create-minimal"; fetchCalls = 0;
  const mini = await railway.create("uji-railway.sbmedia.my.id");
  ok("#2-B create minimal tetap mengembalikan dnsRecords (via query lanjutan)", mini.status.dnsRecords.length === 1);
  ok("#2-B create minimal memakai 2 panggilan (create + customDomain)", fetchCalls === 2);

  // #2-C: 429 -> RailwayApiError dengan Retry-After tersampaikan.
  scenario = "railway-429";
  await throws("#2-C 429 -> RailwayApiError status 429 + retryAfter 120 dtk", () => railway.create("uji-railway.sbmedia.my.id"),
    (e) => e instanceof railway.RailwayApiError && e.status === 429 && e.retryAfterSeconds === 120 && e.rateLimitRemaining === 0);

  // #2-D: available() false + pesan jelas.
  scenario = "railway-create-full";
  const av = await railway.available("uji-railway.sbmedia.my.id");
  ok("#2-D available=false + pesan 'already in use' tersampaikan", av.available === false && (av.message || "").includes("already in use"));

  // #2-E: sertifikat FAILED -> mapRailwayStatus gagal + pesan provider verbatim.
  scenario = "railway-cert-failed";
  const st = await railway.getStatus("cd-x");
  const mapped = mapRailwayStatus(st);
  ok("#2-E cert FAILED -> status gagal", mapped.status === "gagal");
  ok("#2-E pesan error provider verbatim (DNS validation failed + DNS_ERROR)", (mapped.errorMessage || "").includes("DNS validation failed") && (mapped.errorMessage || "").includes("DNS_ERROR"));

  // #2-F: mapRailwayStatus matrix.
  const base = (over: Partial<railway.RailwayDomainStatus>): railway.RailwayDomainStatus => ({
    id: "x", domain: "d", verified: true, certificateStatus: "PENDING",
    dnsRecords: [{ name: "@", type: "CNAME", value: "v", status: "VALID" }], ...over });
  ok("#2-F DNS PENDING -> belum_terverifikasi", mapRailwayStatus(base({ verified: false, dnsRecords: [{ name: "@", type: "CNAME", value: "v", status: "PENDING" }] })).status === "belum_terverifikasi");
  ok("#2-F DNS VALID + cert PENDING -> menunggu_sertifikat", mapRailwayStatus(base({})).status === "menunggu_sertifikat");
  ok("#2-F cert ISSUED -> aktif", mapRailwayStatus(base({ certificateStatus: "ISSUED" })).status === "aktif");

  // #5-A: CF create -> pending + txt pre-validasi.
  scenario = "cf-pending";
  const ch = await cloudflare.create("uji-domain.sbmedia.my.id");
  ok("#5-A CF create status pending + ssl pending_validation", ch.status === "pending" && ch.ssl.status === "pending_validation");
  ok("#5-A CF create membawa TXT pre-validasi", ch.ssl.txt_name === "_cf-custom-hostname.uji-domain" && ch.ssl.txt_value === "abc-123");
  ok("#5-A isActive=false saat masih pending", cloudflare.isActive(ch) === false);

  // #5-B: active + pending_validation -> menunggu_sertifikat (jebakan T1: JANGAN nyatakan aktif).
  scenario = "cf-active-pending";
  const h1 = await cloudflare.getStatus("ch-1");
  ok("#5-B status=active + ssl pending_validation -> menunggu_sertifikat (bukan aktif)", mapCloudflareStatus(h1).status === "menunggu_sertifikat");
  ok("#5-B isActive=false saat ssl belum active", cloudflare.isActive(h1) === false);

  // #5-C: active + active -> aktif.
  scenario = "cf-active-active";
  const h2 = await cloudflare.getStatus("ch-1");
  ok("#5-C status=active + ssl=active -> aktif", mapCloudflareStatus(h2).status === "aktif");
  ok("#5-C isActive=true hanya bila keduanya active", cloudflare.isActive(h2) === true);

  // #5-D: errors[] -> gagal + pesan verbatim.
  scenario = "cf-errors";
  const h3 = await cloudflare.getStatus("ch-1");
  const m3 = mapCloudflareStatus(h3);
  ok("#5-D errors[] -> gagal", m3.status === "gagal");
  ok("#5-D pesan error verbatim ('does not CNAME to this zone')", (m3.errorMessage || "").includes("does not CNAME to this zone"));

  // #5-E: ssl expired -> gagal.
  const mExp = mapCloudflareStatus({ id: "x", hostname: "d", status: "active", ssl: { method: "txt", type: "dv", status: "expired" } });
  ok("#5-E ssl expired -> gagal + pesan kedaluwarsa", mExp.status === "gagal" && (mExp.errorMessage || "").includes("kedaluwarsa"));

  // #5-F: getQuota 404 -> fallback total_count.
  scenario = "cf-pending";
  const q = await cloudflare.getQuota();
  ok("#5-F getQuota 404 -> fallback total_count (used=37, allocated=100, hard_cap=50000)", q.used === 37 && q.allocated === 100 && q.hard_cap === 50000);

  // #5-G: 401 -> CloudflareApiError dengan pesan asli.
  scenario = "cf-401";
  await throws("#5-G 401 -> CloudflareApiError 'Invalid access token'", () => cloudflare.create("uji-domain.sbmedia.my.id"),
    (e) => e instanceof cloudflare.CloudflareApiError && e.status === 401 && e.message.includes("Invalid access token"));

  // Host helpers (pendukung #1/#3).
  // H1/H2 dulu menguji parsePagesSubdomain — helper itu DIHAPUS (D4 di
  // host.ts: slug <owner>-<repo> tidak bisa dipecah kembali, pemecahan
  // strip ambigu). Diganti cek isApex PSL (GAP-9, Fase 0 domain): apex
  // dikenali lewat Public Suffix List, bukan daftar suffix hardcode.
  ok("H1 isApex PSL: sbmedia.my.id + toko.web.id + toko-x.com = apex", isApex("sbmedia.my.id") && isApex("toko.web.id") && isApex("toko-x.com"));
  ok("H2 isApex PSL: www.toko-x.com + a.b.co.uk + blog.sbmedia.my.id bukan apex", !isApex("www.toko-x.com") && !isApex("a.b.co.uk") && !isApex("blog.sbmedia.my.id"));
  ok("H3 isAppHost: origin + git + localhost = app", isAppHost("pages-origin.sbmedia.my.id") && isAppHost("git.sbmedia.my.id") && isAppHost("localhost"));
  ok("H4 isAppHost: custom/wildcard bukan app", !isAppHost("uji-domain.sbmedia.my.id") && !isAppHost("fikri-sbmedia-repo2.pages.sbmedia.my.id"));
  ok("H5 siteNotFoundHtml escape XSS (<script> -> &lt;)", siteNotFoundHtml("<script>alert(1)</script>").includes("&lt;script&gt;") && !siteNotFoundHtml("<script>").includes("<script>alert"));

  console.log(`\nMock #2+#5: PASS=${pass} FAIL=${fail}`);
  if (fail) console.log("HASIL: ADA KASUS GAGAL — lihat di atas.");
  else console.log("HASIL: SEMUA KASUS MOCK LULUS — logika provider lokal terbukti; uji live tetap butuh token.");
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
