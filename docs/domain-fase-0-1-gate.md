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
