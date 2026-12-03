# Pisah Service Pages — Jalur A Wildcard `*.pages.sbmedia.my.id` (Railway Hobby, $0)

> **Status (diperbarui 2026-12-03 23:33 WIB, Tim SB Git Domain):** kode +
> konfigurasi selesai DAN **langkah dashboard SUDAH dieksekusi** —
> service `sb-git-pages` **LIVE** (deployment ACTIVE,
> `sb-git-copy-production.up.railway.app`); `pages.sbmedia.my.id`
> terdaftar di Railway (Available, menunggu DNS); DNS via API Cloudflare
> (DNS-only): CNAME `pages` → `3606hrh4.up.railway.app`,
> TXT `_railway-verify.pages` → `railway-verify=5980…`.
> Catatan lama "langkah dashboard belum dieksekusi" di bawah sudah
> kedaluwarsa — dibiarkan sebagai jejak, yang berlaku adalah status di
> atas + §10 (Fase 2).
> Jangan naik ke Railway Pro dan jangan pakai layanan berbayar apa pun:
> seluruh jalur ini muat di kuota Hobby.

## 1. Kenapa pisah service

Railway tidak punya mode catch-all: setiap hostname harus terdaftar di
service, dan kuota domain custom **Hobby = 2 per service**
(riset `sb-git-domain-custom-research.md` §3.3, §7.5; dokumen resmi Railway
"Working with Domains"). Satu service untuk aplikasi + Pages butuh 3 slot:

| Domain | Service | Slot |
|---|---|---|
| `git.sbmedia.my.id` (aplikasi) | `sb-git` (yang sudah live) | 1 dari 2 |
| `pages.sbmedia.my.id` (apex wildcard) | service Pages baru | 1 dari 2 |
| `*.pages.sbmedia.my.id` (wildcard) | service Pages baru | 1 dari 2 |

Memisah Pages menjadi service kedua dari **repo yang sama** memberi tiap
service kuotanya sendiri — total tetap $0 (Hobby). Bonus: blast radius
Pages terpisah dari aplikasi utama.

**Yang belum terbukti (riset §3.5) dan wajib dikonfirmasi di dashboard
saat eksekusi:** (a) wildcard dihitung **1 slot** kuota, (b) wildcard
diizinkan di paket **Hobby** yang dipakai sekarang. Cek counter domain
sebelum/sesudah menambah (langkah 4). **Bila wildcard ditolak di Hobby
atau dihitung >1 slot: BERHENTI, jangan upgrade ke Pro** ($20/bln) tanpa
persetujuan eksplisit user — laporkan ke koordinator.

## 2. Yang sudah dibuat (kode)

- `PAGES_SERVICE=1` (`backend/src/env.ts`): binary yang sama jalan sebagai
  service Pages-only — hanya `/health` + host-routing Pages
  (`buildPagesApp()` di `backend/src/index.ts`). Tanpa dashboard/API/git.
  Alasan memilih mode ini, bukan service penuh: host-routing
  (`backend/src/domains/host.ts`) sudah mengisolasi Pages dari aplikasi,
  jadi service penuh juga *bisa* jalan — tapi itu membiarkan seluruh
  permukaan API/git hidup di service yang tidak membutuhkannya, dan
  Actions runner + domain-sync akan jalan ganda. Mode Pages-only adalah
  yang paling sederhana dan aman.
- `scripts/railway-start.sh`: di mode Pages-only, migrasi tetap jalan
  (Pages membaca tabel `repos` + `custom_domains`), tapi admin seed dan
  Actions runner dilewati otomatis.
- `backend/src/index.ts` (`main()`): di mode Pages-only, worker
  `domain-sync` **tidak** dijalankan — service aplikasi adalah
  satu-satunya pemiliknya (polling ganda memboroskan rate limit provider;
  advisory lock Postgres 727271 hanya pengaman darurat).
- `railway.json`: **tidak berubah** — healthcheck `/health` sama di kedua
  service (service Pages menjawab `{"service":"sbgit-pages",...}`).
- `backend/scripts/smoke-pages-service.ts`: tes inject 18 cek (lihat §6).

Perilaku service Pages per Host (efektif, setelah aturan edge-secret):

| Host | Respons |
|---|---|
| `<owner>-<repo>.pages.sbmedia.my.id` (repo publik) | Konten Pages repo itu |
| Domain custom `aktif` (jalur B, via header edge + secret) | Konten Pages repo yang dipetakan |
| Host tak dikenal / `pages-origin.sbmedia.my.id` tanpa header edge / apex `pages.sbmedia.my.id` | 404 HTML bermerek SB Git |
| `git.sbmedia.my.id` | **308** ke `https://git.sbmedia.my.id` + path+query yang sama (dipilih redirect, bukan 404: pengunjung yang mengetik host aplikasi di service Pages hampir pasti mencari aplikasinya; service ini memang tidak menyajikan dashboard) |

Yang **sengaja tidak** dilayani service Pages: `/api/...` dan
`/pages/:owner/:repo/*` berbasis path (404) — itu tetap tugas service
aplikasi. Verifikasi lokal Pages memakai header `Host`, bukan path.

## 2b. Replikasi isi repo — volume Pages TIDAK berbagi disk (Fase 2)

Volume Railway itu per-service dan **tidak bisa dibagi antar-service**.
Service Pages punya volume sendiri (`bountiful-volume`, `/data/repos`)
yang mulai **kosong**, sementara `servePagesRepo` hanya membaca bare
repo dari disk lokal (`git --git-dir <barePath> cat-file/show`) — tidak
pernah clone/fetch atau memanggil service aplikasi. Tanpa replikasi,
Pages **tidak pernah** bisa menyajikan repo apa pun: `resolvePagesRepo`
menemukan repo di Postgres (DATABASE_URL dipakai bersama), lalu
`servePagesRepo` 404 karena `barePath` tidak ada. Verifikasi live Fase 2
(2026-12-03 23:34 WIB): `pages.sbmedia.my.id` menjawab 404 bermerek,
dan uji `--resolve` membuktikan edge Railway menutup koneksi untuk Host
yang belum terdaftar — dua blocker yang berbeda, jangan dicampur.

Perbaikan (kode, sudah di `main` — lihat `ensurePagesMirrorRepo` di
`backend/src/git.ts`, dipanggil di awal `servePagesRepo`):

- Bila bare repo belum ada di disk lokal **dan** proses ini jalan
  sebagai service Pages-only (`PAGES_SERVICE=1`), clone `--mirror` dari
  service aplikasi lewat git HTTP publik (tanpa auth — terbukti live:
  `git ls-remote https://git.sbmedia.my.id/fikri-sbmedia/nara-novel.git
  HEAD` -> `30390344…`). Clone `--mirror` mengambil semua ref.
- Bila mirror sudah ada, `fetch --prune origin` berkala (refspec mirror
  `+refs/*:refs/*` memperbarui branch lokal `gh-pages`, jadi push baru
  tersaji setelah TTL habis). Gagal fetch tidak menggagalkan request —
  mirror lama tetap disajikan.
- Di luar mode Pages-only fungsi ini tidak clone apa pun (service
  aplikasi adalah pemilik repo; bare yang hilang di sana berarti repo
  memang tidak ada). Lock direktori mencegah dua clone bersamaan;
  kegagalan clone menjawab 404 Pages yang lama.

Variable baru di service Pages (opsional, default sudah benar):

| Variable | Default | Keterangan |
|---|---|---|
| `SBGIT_PAGES_UPSTREAM` | `https://git.sbmedia.my.id` | Host git HTTP service aplikasi |
| `SBGIT_PAGES_MIRROR_TTL_MINUTES` | `15` | Interval refresh mirror |

Catatan operasional: request pertama untuk satu repo lambat satu kali
(clone mirror); setelah itu tersaji dari disk volume Pages dan bertahan
antar-deploy. Bila service aplikasi sedang mati, repo yang belum pernah
di-mirror menjawab 404 sampai aplikasi hidup lagi — repo yang sudah
di-mirror tetap tersaji (paling lama setua TTL terakhir yang berhasil).

## 3. Prasyarat sebelum mulai

- [ ] Kode di bawah ini sudah di-push ke `main` (commit ada di §7).
- [ ] Project Railway `gleaming-reprieve` masih paket **Hobby** (cek
      Settings project — bila sudah Pro, anggaran slot di §1 tetap benar,
      tapi laporkan karena asumsi biaya berubah). **Fakta 2026-12-03
      23:30 WIB: proyek masih TRIAL (29 hari / $4.76 tersisa),
      `RAILWAY_DOMAIN_LIMIT=2` sudah diset di service aplikasi.**
- [ ] Service aplikasi `sb-git` masih live di `https://git.sbmedia.my.id`
      dengan **1 slot** domain terpakai (`git.sbmedia.my.id`).
- [ ] Akses dashboard Railway akun `sakurabeatmedia@gmail.com` + akses
      DNS `sbmedia.my.id` (**via API Cloudflare** — nameserver sudah
      pindah ke Cloudflare 2026-12-03 08:52 WIB; bukan lagi panel
      murah.co.id — untuk langkah 5).

> **PELAJARAN GitHub App (2026-12-03 23:30 WIB, Tim SB Git Domain):**
> GitHub App Railway (ID **188044543**) terpasang di akun **personal
> DewiKarina** ("All repositories"), BUKAN di organisasi
> `sakurabeatmedia-gif`. DewiKarina tidak punya akses pengaturan org
> (404), sehingga **"New Service → GitHub Repo" di Railway TIDAK bisa
> memilih repo `sakurabeatmedia-gif/sb-git`**. Langkah 1 di §4 di bawah
> ("New Service → GitHub Repo → pilih repo") **tidak bisa dieksekusi**
> untuk repo org dengan instalasi App saat ini. **Jalan keluar yang
> terbukti dipakai untuk service `sb-git-pages`: duplikasi service**
> `sb-git` yang sudah ada. Bila butuh service baru dari repo org,
> duplikasi service yang sudah ada, atau pasang GitHub App Railway di
> organisasi oleh pemilik org (di luar tugas ini; JANGAN minta
> kredensial GitHub lewat kartu aman). Detail lengkap:
> `docs/domain-fase-0-1-gate.md` §7.7.

## 4. Langkah dashboard — buat service Pages

Lakukan di [railway.com](https://railway.com) → project
`gleaming-reprieve`:

1. **New Service → GitHub Repo** → pilih repo
   `sakurabeatmedia-gif/sb-git` (repo yang **sama** dengan service
   aplikasi) → branch `main`, root directory sama (kosongkan / samakan
   dengan service aplikasi). Beri nama service **`sb-git-pages`**.
   ⚠️ **Tidak berlaku untuk repo org dengan instalasi App saat ini**
   (lihat kotak pelajaran GitHub App di §3): picker GitHub Repo tidak
   bisa memilih repo org. **Jalan keluar yang dipakai 2026-12-03:
   duplikasi service `sb-git`** (service Pages dibuat dari duplikat,
   bukan dari picker).
2. Tunggu deploy pertama selesai (build sama dengan service aplikasi;
   service akan start sebagai Pages-only setelah langkah 3 — sebelum
   itu ia jalan sebagai aplikasi penuh; tidak masalah, belum ada domain
   yang mengarah ke sana).
3. **Service `sb-git-pages` → Variables**, isi persis ini:
   | Variable | Nilai | Keterangan |
   |---|---|---|
   | `PAGES_SERVICE` | `1` | Mengaktifkan mode Pages-only |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` | Referensi service Postgres yang **sama** dengan service aplikasi (jangan buat database baru) |
   | `ADMIN_JWT_SECRET` | *(nilai yang sama dengan service aplikasi)* | Masih wajib diisi — `env.ts` menolak start tanpanya, meski mode Pages tidak memakai auth. Salin dari Variables service `sb-git` |
   | `PUBLIC_URL` | `https://pages.sbmedia.my.id` | Host kanonis service Pages |
   | `SBGIT_EDGE_SECRET` | *(nilai yang sama dengan service aplikasi)* | Wajib sama — secret bersama Cloudflare Worker jalur B; bila kosong, domain custom jalur B tidak bisa routing lewat service ini |
   | `SB_GIT_PAGES_SUFFIX` | *(kosongkan — default `pages.sbmedia.my.id`)* | Hanya isi bila suffix berubah |
   | `SB_GIT_PAGES_ORIGIN_HOST` | *(kosongkan — default `pages-origin.sbmedia.my.id`)* | Hanya isi bila origin berubah |
   | **JANGAN isi** | `RAILWAY_API_TOKEN`, `CLOUDFLARE_API_TOKEN`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `SBGIT_ADMIN_EMAIL`, `SBGIT_ADMIN_PASSWORD` | Token provider + seed hanya dipakai service aplikasi (domain-sync tidak jalan di sini) |
4. **Service `sb-git-pages` → Settings → Networking → Public Networking
   → `+ Custom Domain`**, dan **catat counter slot sebelum menambah**:
   - Tambah **`pages.sbmedia.my.id`** → salin record DNS yang diberikan
     Railway (CNAME + TXT verifikasi).
   - Tambah **`*.pages.sbmedia.my.id`** → salin record DNS yang diberikan
     Railway (menurut riset §3.2: CNAME wildcard → target
     `*.up.railway.app`, CNAME `_acme-challenge` →
     `authorize.railwaydns.net`, + TXT verifikasi kepemilikan; **nilai
     persisnya ambil dari dashboard saat itu, jangan dari dokumen ini**).
   - **Verifikasi kuota:** counter harus menjadi **2/2** di service
     Pages dan tetap **1/2** di service aplikasi. Bila wildcard ditolak
     atau counter menunjukkan angka lain → **STOP, laporkan** (lihat §1).
   - **JANGAN** tambahkan `git.sbmedia.my.id` (atau domain aplikasi
     lain) ke service Pages — host itu ditangani redirect 308 oleh kode,
     bukan oleh domain terdaftar.
5. **DNS via API Cloudflare** (zona `sbmedia.my.id` — nameserver kini
   Cloudflare; BUKAN panel murah.co.id, BUKAN login dashboard
   Cloudflare): pasang semua record dari langkah 4 **tanpa proxy**
   (record CNAME `_acme-challenge` wajib tidak di-proxy — dipakai
   penerbitan sertifikat). Tunggu verifikasi Railway (centang hijau) +
   sertifikat Let's Encrypt terbit (umumnya <1 jam setelah DNS benar;
   Railway mencoba hingga 72 jam).
6. **Redeploy** service `sb-git-pages` sekali setelah semua variable
   terisi (bila deploy pertama sudah jalan sebelum variable diisi).

## 5. Verifikasi live (setelah DNS + sertifikat aktif)

Jalankan dari terminal mana saja (ganti `fikri-sbmedia-sbmedia-website`
dengan slug repo publik yang punya Pages):

```bash
# 1. Health service Pages (Railway URL service, sebelum domain aktif)
curl -s https://<railway-url-sb-git-pages>/health
# -> {"ok":true,"service":"sbgit-pages","version":"0.1.0","db":true}

# 2. Wildcard menyajikan Pages repo yang benar (HTTPS, tanpa langkah apa pun)
curl -sI https://fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id/
# -> HTTP/2 200

# 3. Repo lain -> situs repo itu (bukan repo pertama)
curl -s https://sbmedia-sb-cloud.pages.sbmedia.my.id/STATUS.md | head -1
# -> # SB Cloud — status

# 4. Host tak dikenal -> 404 bermerek SB Git
curl -s -o /dev/null -w "%{http_code}\n" https://tidak-ada-xyz.pages.sbmedia.my.id/
# -> 404

# 5. Host aplikasi di service Pages -> redirect ke aplikasi
#    (uji via header Host ke Railway URL service Pages; -k karena
#    SNI-nya URL Railway, bukan git.sbmedia.my.id)
curl -sk -H "Host: git.sbmedia.my.id" https://<railway-url-sb-git-pages>/ \
  -o /dev/null -w "%{http_code} %{redirect_url}\n"
# -> 308 https://git.sbmedia.my.id/  (bila ragu, uji ini bisa dilewati —
#    sudah terbukti di tes lokal, lihat §6)

# 6. Service aplikasi tidak berubah
curl -s https://git.sbmedia.my.id/health
# -> {"ok":true,"service":"sbgit",...}
```

## 6. Bukti tes lokal (sudah dilakukan, sebelum push)

- `npx tsc -p tsconfig.json --noEmit` — **lolos**.
- `npx tsx backend/scripts/smoke-pages-service.ts` — **18/18 lolos**:
  `/health` 200 `sbgit-pages` + `db:true`; wildcard menyajikan file
  Pages repo yang benar (`sb-cloud` → `/STATUS.md`, `forgebase` →
  `/ARCHITECTURE.md`, dan file silang 404); wildcard/host tak dikenal →
  404 HTML; `git.sbmedia.my.id` → 308 dengan path+query dipertahankan;
  `pages-origin` tanpa header edge → 404; apex `pages.sbmedia.my.id` →
  404; header edge + secret benar → 200, secret salah → 404;
  `/api/...` dan `/pages/...` path-based → 404; regresi `buildApp()`
  penuh tetap menyajikan wildcard yang sama.
- Tes biner sungguhan lewat `scripts/railway-start.sh`
  (`PAGES_SERVICE=1 PORT=3199`): log mencetak
  `PAGES_SERVICE=1 — Pages-only mode: skipping admin seed and Actions
  runner` + `domain-sync tidak dijalankan`; curl `/health` 200
  `sbgit-pages`, wildcard `/STATUS.md` 200, host tak dikenal 404,
  `git.sbmedia.my.id` 308, `/api/...` 404, header edge + secret 200.
- Catatan: `scripts/smoke-http.ts` (milik worker domain) saat ini
  **7 ok, 2 gagal** — keduanya pre-existing, bukan dari perubahan ini:
  teks error ekspektasi `Repository not found` vs aktual
  `repository not found: nope/nope` (teks dari access-fix 58934932);
  terbukti sama sebelum perubahan ini di-stash.

## 7. Yang sudah dibuat (file + commit)

- `backend/src/env.ts` — flag `PAGES_SERVICE`.
- `backend/src/index.ts` — `buildPagesApp()` + `registerPagesOnlyRoutes()`,
  `main()` bercabang mode Pages (skip `startDomainSync()`), listener
  HTTPS lokal ikut mode Pages.
- `scripts/railway-start.sh` — seed + Actions runner dilewati di mode
  Pages-only (migrasi tetap jalan).
- `backend/.env.example` — dokumentasi `PAGES_SERVICE` + kebutuhan env
  service Pages.
- `backend/scripts/smoke-pages-service.ts` — tes 18 cek (inject, butuh
  Postgres lokal + repo fixture `sbmedia/sb-cloud`).
- `docs/pages-service-split.md` — dokumen ini.
- `railway.json` — **tidak berubah** (sengaja; healthcheck `/health`
  sama di kedua service).
- Tidak disentuh (milik worker lain): `backend/src/domains/cloudflare.ts`,
  `backend/src/domains/domain-sync.ts`, `backend/src/routes/domains.ts`.

Commit: `b3399517944cb71dc13710a39402c91a599cf37d` — "SB Git: Pages-only
service mode (PAGES_SERVICE=1) + split-service guide" (push 2026-12-02,
6 file: `backend/src/env.ts`, `backend/src/index.ts`,
`scripts/railway-start.sh`, `backend/.env.example`,
`backend/scripts/smoke-pages-service.ts`, `docs/pages-service-split.md`).
Terverifikasi: remote HEAD = commit ini, `backend/src/env.ts` remote
mengandung `pagesService`, panduan ini ada di remote.

## 8. Rollback

- **Domain bermasalah:** hapus domain itu di service `sb-git-pages` →
  Settings → Networking (wildcard + apex dihapus terpisah). Service
  aplikasi tidak terpengaruh.
- **Service bermasalah:** hapus service `sb-git-pages` dari project.
  Aplikasi (`git.sbmedia.my.id`) dan semua URL `/pages/...` berbasis
  path tetap hidup seperti sebelum pemisahan.
- **DNS:** hapus record `pages` / `*.pages` / `_acme-challenge` di
  zona Cloudflare via API bila rollback permanen.

## 9. Yang masih butuh parent (browser)

1. Langkah §4–§5 (buat service, isi variable, tambah 2 domain,
   pasang DNS, verifikasi live). Perkiraan slot setelah selesai:
   service aplikasi **1/2**, service Pages **2/2** — sesuaikan dengan
   hasil verifikasi resmi bila berbeda (lihat §1).
   **Status 2026-12-03 23:30 WIB: SELESAI — service `sb-git-pages`
   live, counter persis 1/2 (aplikasi) dan 2/2 (Pages) seperti
   perkiraan.**
2. Konfirmasi hasil uji wildcard §1 (slot + Hobby) ke koordinator.
   **Status 2026-12-03 23:30 WIB: wildcard `*.pages.sbmedia.my.id`
   terdaftar di Railway (1 slot) — verifikasi live §5 masih menunggu
   DNS + sertifikat.**
3. Bila langkah 4 butuh `pages-origin.sbmedia.my.id` sebagai domain
   Railway (jalur B Cloudflare): itu **bukan** bagian tugas ini —
   domain origin didaftarkan worker jalur B (butuh 1 slot; di Hobby
   harus menumpang service aplikasi atau menunggu keputusan slot).
   Jangan tambahkan ke service Pages tanpa arahan koordinator (kuota
   Pages sudah 2/2 penuh).
   **Pembaruan Fase 2 (2026-12-03 23:33 WIB):** slot bebas tinggal 1
   (service `sb-git`) dan slot itu hak apex `sbmedia.my.id` (jalur C
   wajib). Rencana jalur B yang hemat slot: Worker rewrite Host
   langsung ke domain Railway-generated service Pages
   (`sb-git-copy-production.up.railway.app`, 0 slot), bukan ke
   `pages-origin`. Bila tim jalur B bersikeras memakai
   `pages-origin`, apex vs origin berebut 1 slot — apex menang.
   Detail: `docs/domain-fase-0-1-gate.md` §7.4 Cabang A.

## 10. Fase 2 — status + anggaran slot + rencana apex (2026-12-03 23:33 WIB)

Rencana lengkap ada di `docs/domain-fase-0-1-gate.md` §7. Ringkasan
yang menyangkut dokumen ini:

- **Anggaran slot (fakta):** service `sb-git` 1/2 terpakai
  (`git.sbmedia.my.id`) → 1 bebas; service Pages 2/2 terpakai
  (`pages.sbmedia.my.id` + `*.pages.sbmedia.my.id`) → 0 bebas.
  **Total bebas: 1 slot.** Kebutuhan Fase 2 bila semua lewat Railway:
  novel (1) + apex (1) + `pages-origin` (1) = 3 → TIDAK MUAT.
- **Urutan:** `novel.sbmedia.my.id` dulu (saat ini NXDOMAIN — mati),
  apex `sbmedia.my.id` terakhir. Worker `sb-site-proxy` yang melayani
  apex hari ini HANYA dimatikan setelah jalur baru 200 stabil.
  Urutan bukti wajib tiap domain: daftar di provider → `curl
  --resolve <domain>:443:<IP-edge>` 200 + isi repo benar → baru ubah
  DNS publik → verifikasi tanpa `--resolve` + DoH.
- **Cabang A** (uji #1 Worker rewrite LULUS + token CF baru):
  novel → jalur B (0 slot, origin langsung `.up.railway.app`);
  apex → jalur C di service `sb-git` (slot bebas terakhir). MUAT.
- **Cabang B** (uji #1 GAGAL): novel + apex butuh 2 slot, tersedia 1.
  Default B1: novel dulu di `sb-git`, apex tetap di Worker. Opsi B3
  (hapus `pages.sbmedia.my.id` dari Pages — hari ini hanya 404 —
  untuk membebaskan 1 slot) dan B4 (service ketiga) perlu keputusan
  koordinator + verifikasi dulu, BUKAN eksekusi sepihak.
- **Token Railway API DIBUTUHKAN** untuk otomasi Fase 2 (workspace
  token, `railway.com/account/tokens`, simpan sebagai
  `RAILWAY_API_TOKEN` di service `sb-git` + `RAILWAY_PROJECT_ID` /
  `RAILWAY_ENVIRONMENT_ID` / `RAILWAY_SERVICE_ID`). **KOREKSI:**
  `RAILWAY_SERVICE_ID` Fase 2 = ID service **`sb-git`**, bukan Pages
  (Pages 2/2 penuh) — komentar `RAILWAY_SERVICE_ID` di
  `backend/.env.example` dan `test-2-railway-api.sh` sudah kedaluwarsa.
- **Kartu panel Pages "0/100 hostname gratis · Slot Railway: 2/2
  tersisa" MENYESATKAN** (analisis lengkap di gate doc §7.6): angka
  dihitung dari tabel `custom_domains` lokal (0 baris), bukan dari
  Railway — tidak menghitung 3 domain manual, dan menggabung dua
  anggaran per-service menjadi satu angka global. Service Pages
  (target API yang didokumentasikan) sebenarnya 0 slot bebas.
  Jangan pakai angka panel sebagai dasar keputusan slot.
