# Projects Level User + Automation (J-3/J-4)

**Tim:** Tim SB Git Parity (Tim Projects) — chat "SB Git — Tiru Semua GitHub"
**Status:** selesai + terverifikasi lokal (lihat bukti uji di bawah)

## J-3 — Projects level user

GitHub punya Projects di tiga level: repo, organisasi, dan pengguna.
SB Git sebelumnya hanya punya repo + org. Sekarang pengguna juga punya.

### Model data

Tidak ada kolom baru: tabel `projects` sudah punya `owner_id` sejak
migrasi 002. Proyek user adalah baris dengan `repo_id NULL`,
`org_id NULL`, `owner_id = pemilik`. Migrasi 011 hanya menambah indeks
`idx_projects_owner_user` (daftar proyek user) + tabel `project_rules`
(untuk J-4).

### Visibilitas

Profil SB Git selalu publik — tidak ada konsep profil privat di SB Git.
Maka proyek user mengikuti profilnya: **daftar + detail + item bisa
dibaca siapa pun, termasuk anon**. Yang bisa membuat / menambah item /
mengubah / menghapus hanya pemilik proyek. Item issue/PR boleh berasal
dari repo mana pun yang bisa dibaca pemiliknya (publik, milik sendiri,
atau sebagai kolaborator/anggota org) — repo privat orang lain ditolak
404.

### Endpoint baru (semua di `backend/src/routes/projects.ts`)

| Endpoint | Izin |
|---|---|
| `GET /api/v1/users/:username/projects` | publik |
| `GET /api/v1/users/:username/projects/:id` | publik |
| `GET /api/v1/users/:username/projects/:id/items` | publik |
| `GET /api/v1/user/projects` | pemilik (login) |
| `POST /api/v1/user/projects` | pemilik |
| `GET /api/v1/user/projects/:id` | pemilik |
| `GET /api/v1/user/projects/:id/items` | pemilik |
| `POST /api/v1/user/projects/:id/items` | pemilik |
| `PATCH /api/v1/user/projects/:id/items/:item` | pemilik |
| `DELETE /api/v1/user/projects/:id/items/:item` | pemilik |
| `POST /api/v1/user/projects/:id/fields` | pemilik |
| `DELETE /api/v1/user/projects/:id` | pemilik |

Proyek user mendapat field Status default + custom field seperti proyek
repo/org (helper yang sama dipakai ulang, tanpa duplikasi besar).

### UI

- Tab **Projects** di halaman profil (`dashboard/src/pages/Profile.tsx`,
  `?tab=projects`) — memakai `UserProjectsPage` baru di
  `dashboard/src/pages/Projects.tsx`. Profil sendiri bisa buat/hapus
  proyek + kelola item; profil orang lain hanya lihat (read-only).
- Board + table yang sama dengan proyek repo/org (`ProjectBoard`
  dipakai ulang; prop `readOnly` menyembunyikan form tambah/pindah/
  hapus untuk penonton).

## J-4 — Projects automation

Aturan otomatis per proyek, ala GitHub Projects (beta) yang
disederhanakan. Implementasi di `backend/src/projects-automation.ts`,
tabel `project_rules` (migrasi 011).

### Tipe aturan

| Tipe | Config | Perilaku |
|---|---|---|
| `label_to_status` | `{label, status}` | item issue berlabel X dipindah ke status Y (status harus opsi kolom Status proyek) |
| `issue_closed_to_done` | `{status?}` | item issue yang state-nya `closed` dipindah ke Done (atau status lain) |
| `pr_merged_to_done` | `{status?}` | item PR yang state-nya `merged` dipindah ke Done |
| `auto_add` | `{repo: "owner/name", labels?, include_prs?, status?}` | issue/PR open di repo itu yang belum ada di proyek ditambahkan otomatis; filter `labels` hanya untuk issue (PR di SB Git tidak punya label); repo harus dalam jangkauan proyek (repo proyek itu sendiri / repo org-nya / repo yang bisa dibaca pemilik proyek user) |

Semua aturan idempotent: hanya item yang berubah yang ditulis, dan
aturan yang di-disable tidak berjalan. Dalam satu kali jalan, aturan
`auto_add` diproses dulu supaya item yang baru masuk langsung ikut
diproses aturan label/status.

### Kapan aturan berjalan — BATAS JUJUR

Tidak ada event bus di backend SB Git. `collab-shared.ts` hanya punya
`notify()` untuk notifikasi, yang dipanggil dari dalam handler
`routes/prs.ts` / `routes/issues.ts` — memakai jalur itu tanpa mengedit
kedua file tersebut tidak dimungkinkan, dan kedua file itu milik tim
lain (batas konflik). Maka automation **bukan event-driven penuh**.
Aturan berjalan dari tiga titik:

- **(a) saat board proyek dimuat** — `projectDetail()` memanggil
  `applyRulesOnLoad()` (best-effort; GET tidak pernah gagal karena
  aturan; bila tidak ada aturan aktif, tidak ada query tulis);
- **(b) tombol "Run rules now"** — `POST /api/v1/projects/:id/rules/run`
  (juga ada di UI panel Automation);
- **(c) saat item ditambahkan** — `applyRulesToItem()` untuk aturan
  label/closed/merged pada item itu saja (auto_add tidak berlaku di
  titik ini).

Konsekuensi: issue yang ditutup / PR yang di-merge **tidak langsung**
memindahkan kartu detik itu juga. Kartu pindah saat board berikutnya
dibuka, atau saat pemilik menekan Run. UI menyatakan batas ini secara
eksplisit di panel Automation. Untuk menjadi event-driven penuh,
nantinya perlu hook di `routes/issues.ts` (saat issue ditutup) dan
`routes/prs.ts` (saat PR di-merge) yang memanggil `runProjectRules()`
— itu pekerjaan lanjutan di luar batas file tim ini.

### Endpoint aturan (satu namespace untuk ketiga level proyek)

| Endpoint | Izin |
|---|---|
| `GET /api/v1/projects/:id/rules` | baca mengikuti level proyek (repo: read repo; org: anggota; user: publik) |
| `POST /api/v1/projects/:id/rules` | tulis mengikuti level proyek (repo: Write; org: anggota; user: pemilik) |
| `PATCH /api/v1/projects/:id/rules/:ruleId` | tulis; hanya `enabled` yang bisa diubah |
| `DELETE /api/v1/projects/:id/rules/:ruleId` | tulis |
| `POST /api/v1/projects/:id/rules/run` | tulis; mengembalikan `{applied, actions[]}` |

### UI automation

Panel **Automation** di bawah board (`ProjectBoard`, jadi tampil di
proyek repo, org, DAN user): daftar aturan + buat aturan (form per
tipe) + enable/disable + hapus + tombol "Run rules now" dengan hasil
jumlah perubahan. Penonton (read-only) hanya melihat daftar aturan.

## Bukti uji lokal

- `backend/tests/user-projects-automation.test.ts` (Fastify inject +
  Postgres lokal): **54 cek PASS, 0 FAIL** — J-3 (CRUD + visibilitas +
  custom field + hapus) dan J-4 (validasi aturan, label_to_status saat
  tambah item, issue_closed_to_done via Run, auto_add saat board dimuat
  + filter label, disable/enable, pr_merged_to_done, aturan di proyek
  repo). Dijalankan dua kali (DB throwaway baru tiap jalan).
- `backend/test-e2e-parity-projects.sh` (backend HTTP sungguhan :3001,
  DB throwaway): **31 langkah PASS, 0 FAIL**.
- Regresi: `backend/test-e2e-round6-p1b.sh` (org projects + email):
  **48 langkah PASS, 0 FAIL** — tidak ada regresi di proyek org.
- `npx tsc --noEmit` backend: bersih. `npm run build` dashboard
  (`tsc -b && vite build`): bersih.

## Yang sengaja TIDAK dibuat

- **Event-driven penuh** (aturan jalan detik issue ditutup / PR
  di-merge): butuh edit `routes/issues.ts` / `routes/prs.ts` /
  `git-hook.ts` — di luar batas file tim ini. Lihat "Batas jujur" di atas.
- **Proyek user privat / visibilitas per-proyek**: SB Git tidak punya
  konsep profil privat; proyek user mengikuti profil (publik). Bila
  nanti ada profil privat, visibilitas proyek tinggal mengikuti kolom
  yang sama.
- **Aturan berbasis assignee / milestone / tanggal**: GitHub Projects
  beta punya lebih banyak pemicu; empat tipe di atas menutup contoh
  yang diminta tugas.
- **Workflow / Actions untuk Projects**: di luar cakupan — ini aturan
  board, bukan CI.
