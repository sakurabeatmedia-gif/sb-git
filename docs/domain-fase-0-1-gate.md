# Gerbang Deploy + Verifikasi Domain SB Git — Fase 0 Selesai, Fase 1 Menunggu Dashboard

> **Tim:** SB Git Domain — Implementasi
> **Tanggal:** 2026-12-03 ~23:30 WIB
> **Repo:** `sakurabeatmedia-gif/sb-git`, branch `main`
> **Rencana:** `~/workspace/sb-git-domain-audit/AUDIT-DOMAIN-SB-GIT.md` (§6)
> **Panduan pisah service:** `docs/pages-service-split.md`

## 1. Commit yang harus di-deploy

**`2704ce9`** — "SB Git Domain: Fase 0 — GET/POST settings/pages (GAP-1),
isApex PSL (GAP-9), batas+rate limit domain (GAP-10), status domain-sync
(GAP-7), commit di /health (GAP-13) (Tim SB Git Domain — Implementasi)"

14 file, +595/−32. Remote HEAD sebelum commit ini: `487ee5f`.

**Cara deploy (induk, via browser — BUKAN tugas implementasi):**
Railway proyek `gleaming-reprieve` → service `sb-git` → Settings → Source
→ "Check for updates" → "Update". Deploy manual; jangan redeploy service
lain.

**Setelah deploy, verifikasi dari luar (tanpa login apa pun):**

```bash
curl -s https://git.sbmedia.my.id/health | jq .
# Harus: {"ok":true,"service":"sbgit","version":"0.1.0","db":true,
#         "commit":"2704ce9...", "domain_sync":{...}}
```

- `commit` harus `2704ce9` (atau lebih baru yang mengandung commit ini).
  Bila `commit` masih `null`/lama → deploy belum jalan di commit ini,
  jangan lanjut ke langkah berikut.
- `domain_sync.configured` = `false` sampai token provider dipasang
  (normal untuk sekarang — lihat §3). `domain_sync.pending` = jumlah
  domain yang menunggu polling.

## 2. Yang selesai di Fase 0 (kode, sudah dites lokal)

| Gap | Perbaikan | Bukti |
|---|---|---|
| GAP-1 kritis | `GET + POST /api/v1/repos/:owner/:repo/settings/pages` di `backend/src/routes/settings.ts` (kontrak persis `RepoSettings.tsx`: `{ pages: { enabled, source, custom_domains[] } }`); tabel baru `repo_pages` (migrasi `014_repo_pages.sql`); `servePagesRepo` menghormati `enabled=false` + `source` yang dipilih; POST domain menolak repo yang Pages-nya mati (409) | `test-fase0-pages-settings.sh`: **31/31 lolos** (backend sungguhan + Postgres uji + repo fixture gh-pages + /docs) |
| GAP-9 | `isApex()` memakai Public Suffix List (pustaka `psl`, baru di `package.json`) — `toko.web.id`, `toko.com.sg` kini benar apex; daftar hardcode dihapus | `smoke-pure.ts` + mock H1/H2; `toko.com.sg` gagal di implementasi lama, lolos sekarang |
| GAP-10 | Batas 5 domain/repo + rate limit 10 pendaftaran/jam/repo di POST domain (`SB_GIT_MAX_DOMAINS_PER_REPO`, `SB_GIT_DOMAIN_POSTS_PER_HOUR`) | 409 saat 5 domain, 429 saat 10/jam — dibuktikan di skrip Fase 0 |
| GAP-7 | Status kesehatan domain-sync: `GET /health` → `domain_sync` (token terpasang? siklus terakhir? pending?) + `GET /api/v1/admin/domain-sync/status` (site admin saja) + peringatan log saat token kosong | `test-fase0-pages-settings.sh` (health + endpoint admin 403/200) |
| GAP-8 | `railway_domain_limit_source` (`"env"` vs `"default"`) diekspos di respons daftar domain + `/usage` + status sync; peringatan log tiap start bila `RAILWAY_DOMAIN_LIMIT` belum diset; `.env.example` diperbarui | Respons API + log startup |
| GAP-13 | `GET /health` membawa `commit` (`RAILWAY_GIT_COMMIT_SHA` / `GIT_COMMIT`) — deployment live bisa dicocokkan dengan repo | `curl /health` lokal: field `commit` ada |
| Tes lama | `test-local-provider-mocks.ts` diperbaiki (H1/H2 menguji helper `parsePagesSubdomain` yang sudah dihapus di D4 — diganti cek `isApex` PSL); `smoke-pure.ts` +3 cek PSL | Mock **30/30 lolos**; `smoke-pure` **49/50** (1 gagal pre-existing: ekspektasi usang "site admin bisa baca repo org privat" — sudah gagal di HEAD bersih `487ee5f`, 46/47 di sana; bukan dari perubahan ini); host-resolution lokal **12/12 lolos** (`test-fase0-host-resolution.sh`) |
| Build | `npm run build` (tsc) lolos | — |

**Tidak berubah (sengaja):** tidak ada perubahan DNS; Worker Cloudflare
`sb-site-proxy` tidak disentuh (masih melayani `sbmedia.my.id`);
tidak ada perubahan ke tunnel PaaS / repo lain; Fase 3 (Cloudflare for
SaaS) TIDAK dikerjakan — token `forgebase` tidak punya scope
`SSL and Certificates:Edit` + `Custom Hostnames:Edit` (semua endpoint
SaaS 403), jadi jalur B tetap terblokir sampai ada token baru.

## 3. Gerbang yang masih tertutup (butuh induk/user — di luar kode)

### Gerbang A — Konfirmasi paket Railway (GAP-8, sebelum isi env)

- **Yang dibutuhkan:** buka dashboard Railway → proyek
  `gleaming-reprieve` → Settings project → lihat paket: **Hobby atau Pro?**
- **Keputusan:**
  - Bila **Hobby** → set di service **`sb-git`** (Variables):
    `RAILWAY_DOMAIN_LIMIT=2`.
  - Bila **Pro** → set `RAILWAY_DOMAIN_LIMIT=20` (atau kosongkan —
    default kode 20, tapi isi eksplisit lebih jujur).
- **Kenapa gerbang:** tanpa ini, alarm slot + `pickProvider` memakai angka
  yang bisa salah (default 20 = asumsi Pro). Kode sekarang memperingatkan
  di log + mengekspos `railway_domain_limit_source: "default"` sampai
  env diisi — cek di `GET /health` → `domain_sync.railway_domain_limit_source`.

### Gerbang B — Buat service `sb-git-pages` + daftarkan wildcard (Fase 1)

Ikuti persis `docs/pages-service-split.md` §4 (langkah dashboard, via
browser — bukan tugas implementasi):

1. Railway → proyek `gleaming-reprieve` → **New Service → GitHub Repo** →
   repo `sakurabeatmedia-gif/sb-git`, branch `main`, nama service
   **`sb-git-pages`**.
2. Variables service `sb-git-pages` (salin nilai dari service `sb-git`
   bila diminta "sama"):
   | Variable | Nilai |
   |---|---|
   | `PAGES_SERVICE` | `1` |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (service Postgres yang sama) |
   | `ADMIN_JWT_SECRET` | sama dengan service `sb-git` |
   | `PUBLIC_URL` | `https://pages.sbmedia.my.id` |
   | `SBGIT_EDGE_SECRET` | sama dengan service `sb-git` (bila sudah ada; bila belum ada di `sb-git`, buat dulu `openssl rand -hex 32` dan isi di KEDUA service — secret ini dipakai jalur B nanti) |
   | **JANGAN isi** | `RAILWAY_API_TOKEN`, `CLOUDFLARE_API_TOKEN`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `SBGIT_ADMIN_EMAIL`, `SBGIT_ADMIN_PASSWORD` |
3. **Catat counter domain service Pages SEBELUM menambah domain.**
4. Service `sb-git-pages` → Settings → Networking → Public Networking →
   `+ Custom Domain`:
   - Tambah **`pages.sbmedia.my.id`** → salin record DNS dari Railway.
   - Tambah **`*.pages.sbmedia.my.id`** → salin record DNS dari Railway
     (nilai persis ambil dari dashboard saat itu, jangan dari dokumen).
   - **Verifikasi kuota:** counter harus menjadi **2/2** di service Pages
     dan tetap **1/2** di service aplikasi (asumsi Hobby).
   - **Bila wildcard ditolak ("not allowed on your plan") atau counter
     menunjukkan angka lain → BERHENTI, jangan upgrade ke Pro, laporkan
     angka persis ke koordinator.**
   - **JANGAN** tambahkan `git.sbmedia.my.id` ke service Pages.
5. **DNS di murah.co.id** (zona `sbmedia.my.id`): pasang semua record dari
   langkah 4 **tanpa proxy** (CNAME `_acme-challenge` wajib tidak
   di-proxy). Tunggu verifikasi Railway + sertifikat terbit.
6. Redeploy service `sb-git-pages` sekali setelah semua variable terisi.

### Gerbang C — Token Railway API (Fase 2, belum dibutuhkan sekarang)

- **Status:** TIDAK ADA token Railway API yang bisa dipakai di
  workspace/vault — pencarian hanya menemukan referensi di
  `.env.example`/dokumen (placeholder, bukan nilai). Token harus dibuat
  baru.
- **Yang dibutuhkan (nanti, untuk Fase 2):** workspace token Railway
  (dashboard `railway.com/account/tokens`, tampil sekali) + catat
  Project/Environment/Service ID service Pages; simpan sebagai env
  `RAILWAY_API_TOKEN` dkk. **di service aplikasi** (bukan Pages).
- **Bukan penghalang Fase 1:** wildcard tidak butuh token API.

### Gerbang D — PAT SB Git (probe terautentikasi, bila diperlukan)

- Probe anon `GET .../settings/domains` menjawab 404 gaya oracle — tidak
  membuktikan endpoint ada/tidak di live. Probe terautentikasi butuh PAT
  yang tidak bisa dijangkau subagent. Bila induk mau membuktikan panel
  Pages live: login sebagai admin repo `fikri-sbmedia/nara-novel` →
  Settings → Pages harus menampilkan form (bukan ErrorBox) setelah deploy
  commit ini.

## 4. Verifikasi Fase 1 — TANPA ubah DNS dulu (urutan wajib)

Setelah Gerbang B langkah 4 selesai (wildcard terdaftar di Railway) dan
**SEBELUM** mengubah DNS apa pun di luar record langkah 5:

```bash
# 1. IP edge Railway (dari domain Railway service Pages):
dig +short <nama-service-pages>.up.railway.app
#    -> catat satu IP, mis. 203.0.113.10

# 2. Buktikan wildcard menyajikan Pages repo flagship TANPA DNS publik:
curl -s --resolve "fikri-sbmedia-nara-novel.pages.sbmedia.my.id:443:203.0.113.10" \
  https://fikri-sbmedia-nara-novel.pages.sbmedia.my.id/ | head -5
#    -> harus 200 + isi Nara Novel (judul/halaman repo itu)

# 3. Repo lain -> situs repo itu (bukan repo pertama):
curl -s --resolve "fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id:443:203.0.113.10" \
  https://fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id/ | head -5

# 4. Host tak dikenal -> 404 bermerek SB Git:
curl -s -o /dev/null -w "%{http_code}\n" --resolve "tidak-ada-xyz.pages.sbmedia.my.id:443:203.0.113.10" \
  https://tidak-ada-xyz.pages.sbmedia.my.id/
#    -> 404
```

**Baru setelah langkah 5 Gerbang B (DNS terpasang) + sertifikat terbit,**
ulangi tanpa `--resolve`:

```bash
curl -sI https://fikri-sbmedia-nara-novel.pages.sbmedia.my.id/  # -> HTTP/2 200
curl -s https://git.sbmedia.my.id/health | jq .commit           # -> "2704ce9..."
```

## 5. Yang TIDAK dilakukan di tugas ini

- Tidak deploy (browser hanya induk).
- Tidak ubah DNS apa pun (murah.co.id / Cloudflare).
- Tidak login dashboard Cloudflare; tidak sentuh Worker `sb-site-proxy`,
  route `sbmedia.my.id/*`, atau tunnel PaaS `paas.sbmedia.my.id`.
- Tidak kerjakan Fase 3 (Cloudflare for SaaS — token tidak punya scope).
- Tidak buat repo/file uji di live; tidak sentuh repo `FIKRI/sbdrama`.

## 6. Skrip verifikasi lokal (di repo, bisa dijalankan ulang)

```bash
# Butuh Postgres lokal + sudo (lihat header tiap skrip):
bash scripts/go-no-go/test-fase0-pages-settings.sh    # 31 cek Fase 0 (GAP-1/7/8/10)
bash scripts/go-no-go/test-fase0-host-resolution.sh   # 12 cek host-resolution #1+#3
ALLOW_INSECURE_DEFAULTS=true ADMIN_JWT_SECRET="$(openssl rand -hex 32)" \
  ./backend/node_modules/.bin/tsx scripts/go-no-go/test-local-provider-mocks.ts  # 30 cek mock
```

— Tim SB Git Domain — Implementasi, 2026-12-03

---

# Lampiran Fase 2 — Rencana Apex + Pemetaan Domain Menjadi Live

> **Tim:** SB Git Domain — Pemetaan Apex Fase 2 + Dokumen Gerbang
> **Tanggal:** 2026-12-03 23:33 WIB
> **Repo:** `sakurabeatmedia-gif/sb-git`, branch `main`, HEAD `b3f2707`
> **Status live (terverifikasi 2026-12-03 23:30 WIB):** deploy `b3f2707`
> AKTIF di service `sb-git`; service `sb-git-pages` AKTIF
> (`sb-git-copy-production.up.railway.app`); `pages.sbmedia.my.id`
> terdaftar di Railway (Available, menunggu DNS); DNS via API Cloudflare
> (DNS-only): CNAME `pages` → `3606hrh4.up.railway.app`,
> TXT `_railway-verify.pages` → `railway-verify=5980…`.

## 7.1 Anggaran slot Railway — fakta yang menentukan semua rencana

Proyek `gleaming-reprieve` (ID `b3a40f40-e562-469b-b217-07f7f34696e7`,
akun `sakurabeatmedia@gmail.com`), paket **TRIAL** (29 hari / $4.76
tersisa), `RAILWAY_DOMAIN_LIMIT=2` (Gerbang A sudah diisi — lihat §7.6
soal apa arti angka ini di panel).

| Service | Domain terdaftar | Terpakai | Sisa |
|---|---|---|---|
| `sb-git` (aplikasi) | `git.sbmedia.my.id` | 1/2 | **1** |
| `sb-git-pages` (Pages) | `pages.sbmedia.my.id`, `*.pages.sbmedia.my.id` | 2/2 | **0** |
| **Total** | | | **1 slot bebas** |

**Kebutuhan Fase 2 bila semua lewat registrasi Railway (jalur C):**
`novel.sbmedia.my.id` (1 slot) + `sbmedia.my.id` apex (1 slot) +
`pages-origin.sbmedia.my.id` (1 slot, prasyarat jalur B menurut
`scripts/go-no-go/test-1-host-rewrite.sh` butir 3) = **3 slot, hanya 1
tersedia → TIDAK MUAT.** Karena itu Fase 2 bercabang pada hasil uji #1
(Worker rewrite) — lihat §7.4. **JANGAN upgrade ke Pro** tanpa perintah
user; Trial hanya 1 custom domain/service dan itu sudah penuh di Pages.

## 7.2 Pemetaan: bagaimana domain custom menjadi live (kode HEAD `b3f2707`)

Dibaca dari `backend/src/domains/{cloudflare,domain-sync,host,railway}.ts`
dan `backend/src/routes/domains.ts`.

### Alur pendaftaran (POST `/api/v1/repos/:owner/:repo/settings/domains`)

1. `normalizeHostname` — tolak IP/path/port/wildcard `*`/hostname
   platform; `isApex` memakai Public Suffix List (`psl`).
2. `pickProvider(hostname)` — **apex → Railway (jalur C)** (Cloudflare
   for SaaS non-Enterprise tidak mendukung apex penuh — Apex Proxying =
   Enterprise); **non-apex → Cloudflare for SaaS (jalur B)**. Jalur C
   dinonaktifkan otomatis bila slot tersisa ≤ 5, kecuali domain
   platform (`SB_GIT_PLATFORM_DOMAINS`, default `sbmedia.my.id,
   www.sbmedia.my.id`).
3. **Daftarkan ke provider DULU, baru simpan baris DB** — bila provider
   gagal, tidak ada baris sampah. `provider_id` + `dns_records` +
   `verification_token` yang disimpan selalu nyata.
4. Baris `custom_domains` dibuat dengan status `belum_terverifikasi`,
   `next_check_at = NOW() + 1 menit`. Batas: 5 domain/repo, 10
   pendaftaran/jam/repo.

### Worker `domain-sync` — polling 5 menit (`domain-sync.ts`)

- Dijalankan **hanya di service aplikasi** (`main()` memanggil
  `startDomainSync()` bila bukan `PAGES_SERVICE`; service Pages tidak
  menjalankannya). Siklus pertama langsung saat start, lalu
  `setInterval` 5 menit.
- Tiap siklus: advisory lock Postgres `727271` (bila >1 replica, hanya
  satu worker polling); ambil maks **20 baris** berstatus
  `belum_terverifikasi` / `menunggu_sertifikat` / `pending_hapus` yang
  `next_check_at`-nya sudah lewat; jeda 250 ms antar panggilan ke
  provider yang sama.
- Per domain: panggil `railway.getStatus(provider_id)` atau
  `cloudflare.getStatus(provider_id)`, petakan ke status DB:
  Railway `verified + certificateStatus ISSUED` → `aktif`;
  `certificateStatus FAILED` → `gagal`; DNS belum VALID → tetap
  `belum_terverifikasi`. Cloudflare aktif **hanya bila `status=active`
  DAN `ssl.status=active`** (keduanya).
- Backoff: status berubah → cek lagi +1 menit; tidak berubah → +5 lalu
  +15 menit (maks); error provider → +15 menit, `check_failures` +1.
  Status final (`aktif`/`gagal`) tidak dijadwalkan lagi
  (`next_check_at = NULL`).
- 429: hentikan SEMUA polling provider itu untuk siklus ini, tunda
  domain yang belum dicek sampai `Retry-After` berlalu (Railway: header
  `Retry-After` atau 60 dtk; Cloudflare: 60 dtk). Jangan retry
  membabi-buta.
- `pending_hapus` diselesaikan worker: hapus di provider dulu (404 =
  sudah tidak ada), lalu hapus baris DB. Pendaftaran
  `belum_terverifikasi` yang ditinggalkan >30 hari dibersihkan sekali
  sehari (hemat kuota CF — hostname pending ikut dihitung; hemat slot
  Railway).
- Alarm: slot Railway tersisa ≤ 5 → WARN tiap siklus + audit 1×/hari;
  sisa 0 → ERROR. Kuota Cloudflare dicek 1×/jam.
- Kesehatan diekspos di `GET /health` → `domain_sync` dan
  `GET /api/v1/admin/domain-sync/status` (GAP-7, Fase 0): token
  terpasang? siklus terakhir? berapa pending?

### Untuk apa `RAILWAY_API_TOKEN` dipakai

- Client GraphQL Railway (`railway.ts`, `POST
  https://backboard.railway.com/graphql/v2`): `available()`,
  `create()` (`customDomainCreate` — menangani dua bentuk respons:
  bila `status.dnsRecords` tidak ada, query lanjutan `customDomain(id)`
  otomatis), `getStatus()`, `remove()` (`customDomainDelete`).
- Dipakai di **dua tempat**: route POST domain (jalur C) dan worker
  `domain-sync` (polling status domain Railway). Tanpa token, keduanya
  mati (lihat §7.2 akhir).
- Konfigurasi wajib bersama token: `RAILWAY_PROJECT_ID`,
  `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID` — keempatnya harus
  diset atau `railwayConfig()` melempar error. **KOREKSI PENTING (§7.5):**
  `RAILWAY_SERVICE_ID` untuk Fase 2 harus menunjuk service **`sb-git`**
  (target apex), BUKAN service Pages — komentar di
  `backend/.env.example` ("ID service Pages Railway") dan di
  `scripts/go-no-go/test-2-railway-api.sh` ("Service ID service Pages")
  sudah kedaluwarsa untuk Fase 2 karena Pages 2/2 penuh.
- Keamanan (header `railway.ts`): pakai **workspace token**, bukan token
  akun. Token TIDAK punya mode read-only — token bocor bisa membaca env
  var plaintext dan mengubah resource. Simpan sebagai secret server-side
  (env Railway), JANGAN PERNAH ke browser/log/repo.

### Untuk apa `CLOUDFLARE_API_TOKEN` dipakai

- Client REST Cloudflare for SaaS (`cloudflare.ts`,
  `https://api.cloudflare.com/client/v4/zones/{zone_id}/custom_hostnames`):
  `create()` (DCV `txt` + Delegated DCV, sertifikat DV dikelola
  Cloudflare), `getStatus()`, `remove()`, `countHostnames()`/`getUsage()`
  (pagar biaya: hard cap **100 hostname gratis** — `create()` menolak
  hostname ke-101 SEBELUM POST, jadi tagihan $0,10/hostname/bulan tidak
  pernah terjadi).
- Dipakai di: route POST domain (jalur B, non-apex) dan worker
  `domain-sync` (polling status dua lapis CF).
- Konfigurasi wajib bersama token: `CLOUDFLARE_ZONE_ID` (zona
  `sbmedia.my.id`: `bcdb3cc348c7dbbc978165452fed98af`) +
  `CLOUDFLARE_SAAS_CNAME_TARGET` (default `customers.sbmedia.my.id`).
  Scope token yang dibutuhkan: `Zone:SSL and Certificates:Edit` +
  `Zone:Custom Hostnames:Edit`. **Token `forgebase` yang ada TIDAK punya
  kedua scope ini (semua endpoint SaaS 403) — jalur B terblokir sampai
  ada token baru.** JANGAN pakai Global API Key.
- Catatan: tidak ada webhook status hostname di paket non-Enterprise —
  status hanya bisa dibaca dengan polling (worker di atas).

### Bila keduanya tidak diset

- `startDomainSync()`: `configured=false`, log
  `[domain-sync] no provider token configured — domain sync disabled`,
  mengembalikan `null` — **worker tidak berjalan sama sekali**.
  Terlihat di `GET /health` → `domain_sync.configured=false`
  (satu-satunya sinyal operator; sebelum Fase 0 ini diam-diam saja).
- Domain yang didaftarkan (atau sudah ada di DB) **stuck di
  `belum_terverifikasi` selamanya** — tidak pernah menjadi `aktif`,
  jadi `resolvePagesRepo()` (`host.ts`) tidak pernah menyajikannya
  (hanya `status='aktif'` yang dilayani; yang lain → 404 HTML bermerek
  SB Git).
- POST domain baru: `railway.create()` / `cloudflare.create()` melempar
  "client is not configured" → route menjawab **502** dengan pesan
  error itu. Jadi tanpa token, pendaftaran domain custom via UI/API
  **tidak bisa sama sekali** — bukan hanya statusnya yang tidak
  ter-update.
- Satu token saja cukup untuk jalurnya masing-masing: hanya
  `RAILWAY_API_TOKEN` → jalur C jalan, jalur B mati (POST non-apex
  502); hanya `CLOUDFLARE_API_TOKEN` → sebaliknya.

### Routing saat request masuk (`host.ts`)

- `effectiveHostname()`: pakai `X-SbGit-Original-Host` HANYA bila
  `X-SbGit-Edge-Secret` cocok dengan `SBGIT_EDGE_SECRET`; dasarnya
  selalu header `Host` mentah. `X-Forwarded-Host` TIDAK PERNAH dibaca
  (Railway menimpanya). Header edge tanpa secret cocok → **404
  fail-closed**.
- `resolvePagesRepo()`: subdomain `*.pages.sbmedia.my.id` → slug
  dicocokkan PERSIS di SQL (cabang personal `org_id IS NULL` + cabang
  org `o.slug`); domain custom → `custom_domains` `status='aktif'`.
  Hanya repo publik. Terpasang di catch-all dashboard service aplikasi,
  service Pages-only, dan listener HTTPS lokal.
- **GAP-2 (tetap berlaku): Railway edge menolak Host yang tidak
  terdaftar** (probe 23:00 WIB: `curl -H "Host: novel.sbmedia.my.id"
  https://git.sbmedia.my.id/` → 000, empty reply setelah TLS
  handshake). Routing in-app tidak pernah menerima domain custom yang
  belum didaftarkan di Railway, kecuali lewat Host-rewrite Worker
  (jalur B) atau registrasi Railway (jalur C).

## 7.3 Rencana apex Fase 2 — urutan wajib

**Prinsip: `novel.sbmedia.my.id` dulu, apex `sbmedia.my.id` terakhir.
Worker `sb-site-proxy` yang melayani apex hari ini (route
`sbmedia.my.id/*`, ~11,9 MB HTML SB Media, 200) HANYA dimatikan setelah
jalur baru menjawab 200 stabil.**

Pemetaan repo (konfirmasi ke koordinator sebelum cutover):
`novel.sbmedia.my.id` → repo `fikri-sbmedia/nara-novel`;
`sbmedia.my.id` → repo `fikri-sbmedia/sbmedia-website` (sumber gh-pages
menurut `scripts/go-no-go/test-4-apex-murah.sh` `EXPECT_TEXT`).

### Urutan bukti wajib — berlaku untuk SETIAP domain, SEBELUM ubah DNS publik

1. **Daftarkan domain di provider** (API Railway / CF SaaS) → simpan
   `provider_id` + `dnsRecords` + `verificationToken` (respons mentah
   jangan dihapus sebelum selesai).
2. **Ambil IP edge:** Railway: `dig +short
   <nama-service>.up.railway.app` (catat satu IP); jalur B: IP edge
   Cloudflare (resolve `customers.sbmedia.my.id`).
3. **Buktikan tanpa DNS publik:**
   `curl -s --resolve "<domain>:443:<IP-edge>" https://<domain>/`
   → harus **200 + isi repo yang benar** (teks unik gh-pages).
   Host tak dikenal → 404 bermerek SB Git (kontrol negatif).
4. **Baru ubah DNS publik** (API Cloudflare, BUKAN login dashboard):
   jalur C → CNAME DNS-only ke `<target>.up.railway.app` + TXT
   `_railway-verify` bila diminta; jalur B → CNAME (ter-proxy) ke
   `customers.sbmedia.my.id` + TXT DCV bila ada (pre-validasi:
   sertifikat bisa terbit SEBELUM CNAME dipindah).
5. **Verifikasi tanpa `--resolve`** + DoH publik
   (`dns.google` / `cloudflare-dns.com` — `dig` dari VM ini menjawab
   alamat proxy sandbox `198.18.x.x`, BUKAN DNS publik):
   `curl -sI https://<domain>/` → 200; record terlihat di DoH.
6. **Apex paling akhir, dua lapis pengaman:** daftarkan apex di Railway
   → buktikan dengan `curl --resolve` ke konten repo SB Media →
   cutover CNAME apex di zona Cloudflare via API (nameserver kini
   Cloudflare — **CNAME flattening otomatis di apex**; skrip uji #4
   yang masih menyebut panel murah.co.id sudah kedaluwarsa untuk
   langkah ini, lihat §7.8) → **matikan Worker `sb-site-proxy` HANYA
   setelah apex Railway menjawab 200 stabil + TTL lama dilewati**.
   Sampai saat itu Worker tetap hidup sebagai fallback.

### Langkah per domain

| # | Domain | Repo | Jalur | Slot Railway | Bukti `--resolve` |
|---|---|---|---|---|---|
| 1 | `novel.sbmedia.my.id` | `fikri-sbmedia/nara-novel` | B (Cabang A) atau C (Cabang B) | 0 (B) / 1 (C) | 200 + isi Nara Novel |
| 2 | `sbmedia.my.id` (apex) | `fikri-sbmedia/sbmedia-website` | C (wajib — CF SaaS tak dukung apex) | 1 (service `sb-git`) | 200 + isi SB Media |

## 7.4 Dua cabang — tergantung uji #1 (Worker rewrite, tim paralel)

### Cabang A — Uji #1 LULUS (Worker rewrite terbukti) + token CF baru ada

- **`novel.sbmedia.my.id` → jalur B (Cloudflare for SaaS), 0 slot
  Railway.** Prasyarat: token CF baru (scope `SSL and Certificates:Edit`
  + `Custom Hostnames:Edit`), zona SaaS aktif + fallback origin +
  CNAME `customers.sbmedia.my.id` (ter-proxy), Worker rewrite Host +
  `X-SbGit-Original-Host` + `X-SbGit-Edge-Secret` (secret sama di
  Worker + kedua service Railway), uji #1 A–D lolos
  (`scripts/go-no-go/test-1-host-rewrite.sh`). Pendaftaran lewat UI
  otomatis memilih jalur B (non-apex → `pickProvider` → cloudflare).
- **Origin Worker: arahkan langsung ke domain Railway-generated
  service Pages (`sb-git-copy-production.up.railway.app`), BUKAN ke
  `pages-origin.sbmedia.my.id`.** Alasan: `pages-origin` butuh 1 slot
  Railway (prasyarat uji #1 butir 3) dan slot bebas tinggal 1 — slot
  itu hak apex. Domain `.up.railway.app` sudah terdaftar oleh Railway
  sendiri (0 slot). `test-1-host-rewrite.sh` menerima `ORIGIN_HOST`
  lewat env, jadi skrip tetap bisa dipakai dengan origin ini; bila tim
  Worker bersikeras memakai `pages-origin`, catat penyimpangannya dan
  kembalikan keputusan slot ke §7.4 Cabang B (apex vs origin berebut
  1 slot — apex menang, origin menumpang `.up.railway.app`).
- **`sbmedia.my.id` (apex) → jalur C di service `sb-git` (1 slot,
  slot bebas terakhir).** `RAILWAY_SERVICE_ID` harus menunjuk service
  `sb-git` (§7.5). Setelah ini kedua service 2/2 penuh — domain
  Railway baru berikutnya TIDAK MUNGKIN sampai ada slot bebas.
- **Anggaran Cabang A: 1 slot terpakai (apex), 0 tersisa. MUAT.**

### Cabang B — Uji #1 GAGAL / token CF baru tak kunjung ada

Jalur B DITUNDA (aturan `run-all.sh`); jalur C satu-satunya domain
custom. Novel + apex butuh 2 slot, tersedia 1 → **TIDAK MUAT.
Keputusan:**

- **B1 (default yang direkomendasikan): novel dulu, apex tetap di
  Worker.** `novel.sbmedia.my.id` didaftarkan di service `sb-git`
  (slot bebas terakhir) — novel hari ini mati total (NXDOMAIN di DNS
  publik), sementara apex HIDUP via Worker (200). Menukar yang hidup
  dengan yang mati adalah perdagangan yang salah. Apex menunggu
  sampai: (i) Cabang A terbuka, atau (ii) slot bebas lewat B3, atau
  (iii) keputusan user soal service ketiga / Pro.
- **B2 (apex dulu):** hanya bila koordinator memutuskan apex lebih
  penting dari novel. Novel tetap mati sampai slot bebas.
- **B3 (membebaskan slot — opsi, BUKAN keputusan sepihak):**
  `pages.sbmedia.my.id` di service Pages hari ini hanya menyajikan
  404 HTML bermerek SB Git (apex suffix bukan situs; dashboard tidak
  pernah menaut ke sana) — menghapusnya dari Pages membebaskan 1 slot
  di sana, sehingga novel → Pages + apex → `sb-git` (keduanya muat).
  **BELUM BOLEH dieksekusi sebelum diverifikasi:** apakah wildcard
  `*.pages.sbmedia.my.id` tetap bekerja bila apex-nya dihapus di
  Railway (belum ada bukti; uji di domain uji dulu), dan
  `PUBLIC_URL=https://pages.sbmedia.my.id` service Pages ikut mati.
  Keputusan di tangan koordinator.
- **B4 (service ketiga — opsi, perlu keputusan + pantau biaya):**
  service baru dari repo yang sama memberi 2 slot lagi di Hobby.
  BUKAN upgrade Pro, tapi replica ketiga menaikkan pemakaian di paket
  Trial yang tersisa $4.76 — cek usage sebelum memutuskan.

## 7.5 Verdict token Railway API — DIBUTUHKAN untuk otomasi Fase 2

**Ya, workspace token Railway baru benar-benar dibutuhkan.** Alasan:

1. Tanpa `RAILWAY_API_TOKEN`, route POST domain jalur C melempar
   "client is not configured" → **502** (pendaftaran apex/novel via
   UI/API tidak bisa sama sekali).
2. Tanpa token, `domain-sync` tidak berjalan (`configured=false`) —
   domain Railway yang didaftarkan manual + dimasukkan manual ke DB
   akan stuck `belum_terverifikasi` dan **tidak pernah tersaji**
   (`resolvePagesRepo` hanya melayani `status='aktif'`).
3. Uji #2 (`test-2-railway-api.sh`, gerbang jalur C) membutuhkan
   token; tanpa uji #2 lolos, jalur C belum terbukti lewat API.
4. Satu-satunya jalan tanpa token adalah registrasi manual di
   dashboard + baris DB manual tanpa polling — itu membatalkan
   otomasi + status UI yang menjadi isi Fase 2.

**Langkah pembuatan (dokumentasi — JANGAN minta ke user; dibuat
pemilik akun `sakurabeatmedia@gmail.com` lewat dashboard):**

1. Login Railway → klik avatar → **Account Settings → Tokens**
   (`railway.com/account/tokens`) → **Create a workspace token**
   (BUKAN account token). Pilih workspace yang berisi proyek
   `gleaming-reprieve`.
2. **Salin token segera — hanya tampil sekali.** Bila hilang, revoke
   dan buat baru (tidak ada cara melihat ulang).
3. Railway → proyek `gleaming-reprieve` → service **`sb-git`**
   (aplikasi, BUKAN Pages — `domain-sync` hanya jalan di sana) →
   Variables, isi:
   | Variable | Nilai |
   |---|---|
   | `RAILWAY_API_TOKEN` | token dari langkah 2 |
   | `RAILWAY_PROJECT_ID` | `b3a40f40-e562-469b-b217-07f7f34696e7` (proyek `gleaming-reprieve`) |
   | `RAILWAY_ENVIRONMENT_ID` | ID environment production — salin dari dashboard (project → environment selector / Settings) |
   | `RAILWAY_SERVICE_ID` | **ID service `sb-git`** (service Settings) — BUKAN Pages; lihat koreksi §7.2/§7.8 |
   | `RAILWAY_DOMAIN_LIMIT` | `2` (sudah diset — verifikasi) |
4. **Yang harus dicatat** (ke koordinator, BUKAN ke repo/log): tanggal
   pembuatan token, workspace yang dipilih, service ID yang dipakai
   (`sb-git`), dan bahwa token disimpan server-side saja.
5. **Verifikasi:** `curl -s https://git.sbmedia.my.id/health | jq
   .domain_sync` → `configured=true`, `railway_token=true`,
   `railway_domain_limit=2`, `railway_domain_limit_source="env"`.
   Lalu jalankan uji #2 dengan domain uji (`TEST_DOMAIN=
   uji-railway.sbmedia.my.id bash scripts/go-no-go/test-2-railway-api.sh`)
   dan `--cleanup` setelah selesai — SEBELUM menyentuh
   `novel`/`sbmedia.my.id`.
6. **Keamanan:** Railway tidak menyediakan scope granular untuk token
   ini — workspace token berlaku untuk seluruh workspace dan bisa
   membaca env plaintext. Jangan kirim ke browser, jangan tulis di
   chat/log/repo. Bila bocor: revoke di `railway.com/account/tokens`,
   buat baru, rotasi env.

**Token Cloudflare baru** (hanya Cabang A): scope `Zone:SSL and
Certificates:Edit` + `Zone:Custom Hostnames:Edit` pada zona
`sbmedia.my.id` (`bcdb3cc348c7dbbc978165452fed98af`); simpan sebagai
`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ZONE_ID` +
`CLOUDFLARE_SAAS_CNAME_TARGET=customers.sbmedia.my.id` di service
`sb-git`. Token `forgebase` yang ada tidak bisa dipakai untuk ini.

## 7.6 Analisis kartu panel Pages: "0/100 hostname gratis · Slot Railway: 2/2 tersisa"

Terlihat di repo `FIKRI/nara-novel` → Settings → Pages. **Angka "2/2
tersisa" MENYESATKAN — jangan dipakai sebagai dasar keputusan slot.**

Cara angka itu dihitung (kode HEAD `b3f2707`):

- Render: `dashboard/src/pages/RepoSettings.tsx:577-585` — dari respons
  `GET /api/v1/repos/:owner/:repo/settings/domains` (endpoint daftar,
  BUKAN `/usage`): field `cloudflare_usage` +
  `railway_slots_remaining` + `railway_domain_limit`.
- Backend (`backend/src/routes/domains.ts`, handler GET daftar):
  - `railway_slots_remaining = RAILWAY_DOMAIN_LIMIT − COUNT(
    custom_domains WHERE provider='railway' AND status <> 'gagal')`.
  - `cloudflare_usage.used = COUNT(custom_domains WHERE
    provider='cloudflare' AND status <> 'gagal')`, limit selalu 100
    (`CLOUDFLARE_FREE_HOSTNAME_LIMIT`).
- Nilai saat ini: 0 baris CF → `0/100`; 0 baris Railway + env
  `RAILWAY_DOMAIN_LIMIT=2` → `2 − 0 = 2` → **`2/2 tersisa`**.

Tiga alasan menyesatkan:

1. **Tidak menghitung domain yang didaftarkan manual di dashboard
   Railway.** `git.sbmedia.my.id`, `pages.sbmedia.my.id`, dan
   `*.pages.sbmedia.my.id` tidak pernah dimasukkan ke tabel
   `custom_domains` (pendaftaran manual tidak lewat POST API), jadi
   hitungan DB = 0. Kenyataan: service `sb-git` 1/2 terpakai, service
   Pages 2/2 terpakai.
2. **Satu angka global untuk dua anggaran per-service.** Limit Railway
   berlaku PER SERVICE, tapi kode hanya punya satu
   `RAILWAY_DOMAIN_LIMIT` global. Lebih parah: client API
   (`railway.ts`) menarget SATU service (`RAILWAY_SERVICE_ID` —
   didokumentasikan sebagai Pages), dan service Pages itu **0 slot
   bebas**. Panel mengklaim 2 slot bebas, tapi service yang benar-benar
   dipakai API tidak punya slot sama sekali — user yang menambah
   domain apex via UI akan mendapat 502 dari Railway padahal panel
   bilang "2/2 tersisa".
3. **Angka ini lokal-DB, bukan live.** Tidak ada panggilan ke Railway
   untuk menghitungnya. Endpoint `/usage` pun memakai rumus DB yang
   sama untuk Railway (hanya angka Cloudflare yang bisa live — dan itu
   pun akan 403 dengan token `forgebase` saat ini, lalu fallback ke
   DB). Sebelum Gerbang A diisi, default 20 akan menampilkan
   "20/20 tersisa" — lebih menyesatkan lagi.

Apakah `pages.sbmedia.my.id` dihitung di "0/100"? **Tidak — dan itu
benar secara definisi, tapi bukan karena kodenya pintar:**
`pages.sbmedia.my.id` bukan custom hostname Cloudflare dan tidak ada
di `custom_domains` sama sekali. "0/100" kebetulan benar (belum ada
hostname CF yang didaftarkan SB Git) — tapi dengan alasan yang salah
(DB kosong, bukan verifikasi live).

**Perbaikan yang diusulkan (tindak lanjut, BUKAN tugas ini):**
(1) tampilkan angka PER SERVICE (`sb-git` vs `sb-git-pages`) dan beri
nama service target API; (2) hitung dari API Railway (jumlah domain
per service) atau masukkan 3 domain platform sebagai baris
`custom_domains` dengan `provider_id` Railway yang asli (perlu
perhatian: `kind` di migrasi `006` hanya mengizinkan
`'pages_subdomain'/'custom'` — butuh migrasi bila mau jenis
`'platform'`; dan baris tanpa `provider_id` akan ditandai `gagal`
oleh `syncOneRailway`); (3) perbaiki komentar `RAILWAY_SERVICE_ID`
di `.env.example` (§7.8).

## 7.7 Pelajaran GitHub App Railway (ID 188044543) — dicatat supaya tidak terulang

- GitHub App Railway (ID **188044543**) terpasang di akun **personal
  DewiKarina** ("All repositories"), **BUKAN** di organisasi
  `sakurabeatmedia-gif`.
- DewiKarina **tidak punya akses pengaturan organisasi**
  `sakurabeatmedia-gif` (membuka pengaturan org → **404**).
- Akibatnya, di Railway **"New Service → GitHub Repo" TIDAK bisa
  memilih repo `sakurabeatmedia-gif/sb-git`** (repo org tidak muncul
  sebagai pilihan).
- **Jalan keluar yang dipakai (2026-12-03 23:30 WIB): duplikasi
  service** — service `sb-git-pages` dibuat dengan menduplikasi
  service `sb-git` yang sudah ada, bukan lewat "New Service → GitHub
  Repo".
- **Implikasi ke depan:** setiap kali panduan (termasuk
  `docs/pages-service-split.md` §4 langkah 1) menulis "New Service →
  GitHub Repo → pilih repo org", langkah itu **tidak bisa dieksekusi**
  dengan instalasi App saat ini. Pilih salah satu sebelum butuh
  service baru dari repo org: (a) duplikasi service yang sudah ada
  (cara yang terbukti), atau (b) pasang GitHub App Railway di
  organisasi `sakurabeatmedia-gif` oleh pemilik org (butuh akses
  pemilik org — di luar tugas ini; JANGAN minta kredensial GitHub
  lewat kartu aman). Jangan ulangi percobaan "New Service → GitHub
  Repo" untuk repo org tanpa menyelesaikan ini dulu.
- Catatan: repo `sakurabeatmedia-gif/sb-git` adalah repo **publik** —
  clone/pull publik tidak butuh App ini; yang terblokir hanya
  pembuatan service Railway dari repo org lewat picker GitHub.

## 7.8 Koreksi dokumen yang sudah kedaluwarsa (ditemukan saat pemetaan ini)

- `backend/.env.example` + `scripts/go-no-go/test-2-railway-api.sh`:
  `RAILWAY_SERVICE_ID` didokumentasikan sebagai "ID service Pages".
  Untuk Fase 2 harus menjadi **ID service `sb-git`** (target apex;
  Pages 2/2 penuh). Perbaiki komentar sebelum operator mengisi env.
- `scripts/go-no-go/test-4-apex-murah.sh`: langkah manual masih
  menyebut panel murah.co.id (cek ALIAS/ANAME). Nameserver
  `sbmedia.my.id` sudah pindah ke Cloudflare (08:52 WIB 2026-12-03) —
  apex memakai **CNAME flattening di zona Cloudflare via API**, bukan
  panel murah.co.id. Skrip perlu diperbarui (atau diganti cek DoH +
  `curl --resolve` seperti §7.3).
- `docs/pages-service-split.md` §4 langkah 1 ("New Service → GitHub
  Repo → pilih repo") tidak bisa dieksekusi untuk repo org dengan
  instalasi App saat ini — lihat §7.7; panduan diperbarui di dokumen
  itu (duplikasi service sebagai jalan keluar).
- `docs/pages-service-split.md` §3 prasyarat ("langkah dashboard belum
  dieksekusi", "akses DNS di murah.co.id") sudah kedaluwarsa: service
  Pages SUDAH live 23:30 WIB; DNS kini via API Cloudflare.

