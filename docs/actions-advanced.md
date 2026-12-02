# Actions — schedule, event baru, workflow_call & batas runner

Dokumen ini menjelaskan perilaku Actions SB Git yang ditambahkan Tim SB
Git Parity (A-4/A-5/A-6/A-7) — termasuk apa yang SENGAJA tidak dibuat
dan kenapa. Perilaku dasar (push, pull_request, workflow_dispatch,
enam action bawaan ronde 6) sudah ada sebelumnya dan tidak diulang di
sini kecuali bersinggungan.

## 1. `on: schedule` (cron) — A-4

```yaml
on:
  schedule:
    - cron: '*/15 * * * *'   # tiap 15 menit, UTC
    - cron: '0 2 * * 1-5'    # 02:00 UTC hari kerja
```

- Sintaks cron: 5 field POSIX (`minute hour day-of-month month
  day-of-week`), UTC. Per field didukung `*`, `*/n`, `a-b`, `a-b/n`,
  `a,b,c`, angka, dan nama bulan/hari (`JAN`–`DEC`, `SUN`–`SAT`;
  `0` dan `7` sama-sama Minggu). Semantik hari mengikuti cron Vixie:
  bila day-of-month DAN day-of-week sama-sama dibatasi, run terjadi
  bila SALAH SATU cocok.
- Penjadwal: proses backend menjalankan tick tiap 60 detik
  (`ACTIONS_SCHEDULER_INTERVAL_MS`, min 5000 ms) dan membuat SATU run
  per workflow per slot menit UTC. Dedupe per (workflow, slot) —
  tersimpan di input run sebagai `_schedule_slot` — jadi tick yang
  menembak dua kali dalam satu menit (interval pendek, scan lambat)
  tidak pernah membuat run ganda, sementara menit berikutnya tetap
  membuat run baru walaupun head SHA belum berubah.
- Filter `branches:` di bawah `schedule:` dihormati terhadap default
  branch (GitHub tidak mendukung filter ini untuk schedule; SB Git
  menerimanya sebagai tambahan — workflow tanpa filter jalan di
  default branch seperti GitHub).
- Cron tidak valid DITOLAK dengan pesan jelas: tidak dijadwalkan,
  dicatat di `scheduleErrors`, ditampilkan endpoint workflows sebagai
  `schedule_errors`, dan ditulis sebagai warning di log backend
  (`[actions-scheduler] invalid cron skipped: ...`). Workflow dengan
  cron tidak valid tidak pernah membuat run diam-diam.
- Nonaktifkan penjadwal: `ACTIONS_SCHEDULE_ENABLED=0`. Service
  Pages-only (`PAGES_SERVICE=1`) tidak menjalankan penjadwal.
- Keamanan multi-instance: tiap tick memakai Postgres advisory lock
  `727272`; instance kedua melewati tick bila lock dipegang.
- Batas jujur: interval minimum efektif adalah 1 menit (cron GitHub
  tidak mendukung detik); penjadwal adalah polling in-process, bukan
  cron daemon — bila backend mati, tidak ada run yang "mengejar"
  ketertinggalan (missed slot tidak di-backfill).

## 2. Event trigger baru — A-5

| Event | Pemicu | `types` yang dipakai | Workflow dibaca dari |
|---|---|---|---|
| `release` | POST release (draft → `created`, selain itu `published`) | `published`, `created` (+ jenis lain bila dideklarasi) | ref tag |
| `issues` | issue dibuka (`opened`), ditutup (`closed`), dibuka lagi (`reopened`), label dipasang (`labeled`), diedit (`edited`) | `opened`, `closed`, `reopened`, `labeled`, `edited` | default branch |
| `create` | branch dibuat via API, tag dibuat via API, tag baru saat release dibuat | — (tanpa `types`) | ref yang baru dibuat |

- Semua pemanggil bersifat best-effort: kegagalan trigger tidak
  pernah menggagalkan operasi yang memicunya (release/issue/
  branch/tag tetap berhasil dibuat).
- Dedupe: `release` per (workflow, tag, type); `create` per
  (workflow, ref) — membuat ulang branch/tag yang sudah dihapus akan
  menjalankan lagi; `issues` tanpa dedupe — tiap aktivitas adalah
  kejadian berbeda (dua issue dibuka pada commit yang sama harus
  dua-duanya jalan). `push`/`pull_request` tetap dedupe per
  (workflow, head SHA, event) seperti sebelumnya.
- Yang BELUM ada: event `create` untuk branch/tag yang dibuat lewat
  `git push` (post-receive hook hanya memicu `push`/`pull_request`);
  penutupan issue via "Fixes #n" saat PR di-merge tidak memicu
  `issues: closed` (jalur itu milik PR, bukan route issue).

## 3. Reusable workflow (`workflow_call`) — A-7

```yaml
# .github/workflows/reusable.yml
on:
  workflow_call:
    inputs:
      who:
        required: true
        default: world
    secrets:
      TOKEN:
        required: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "hello ${{ inputs.who }}"

# workflow pemanggil
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
    with:
      who: moon
    secrets: inherit        # atau map: TOKEN: ${{ secrets.MY_TOKEN }}
```

- Bentuk yang didukung: lokal `./.github/workflows/<nama>.yml`, dan
  `<owner>/<repo>/.github/workflows/<nama>.yml@<ref>` dari repo lain
  **di server SB Git yang sama** (dibaca dari bare repo di disk;
  tanpa `@ref` memakai default branch repo itu). Job-job workflow
  yang dipanggil dijalankan sebagai bagian dari run pemanggil (log
  yang sama), dengan `inputs` dari `with:` pemanggil + default
  callee, dan `secrets` hanya yang dideklarasikan callee
  (`secrets: inherit` meneruskan semua secret pemanggil).
- Validasi yang menggagalkan dengan pesan jelas: workflow yang
  dipanggil tidak ada, tidak mendeklarasikan `on: workflow_call`,
  input wajib tidak diberi, secret wajib tidak diberi, secret yang
  diteruskan tidak dideklarasikan callee (dilewati + warning),
  siklus pemanggilan, nesting lebih dari 5 level.
- Batas jujur: tidak ada run turunan terpisah (semua job callee
  menumpang pada run pemanggil — status/conclusion per job callee
  tidak tampil sebagai job sendiri di API); `needs:` antar job tidak
  ditegakkan (semua job jalan berurutan sesuai urutan file, seperti
  job biasa); pemanggilan ke github.com atau server lain DITOLAK —
  SB Git tidak pernah mengambil kode workflow dari internet.

## 4. Runner: action bawaan baru — A-6

| Action | Perilaku SB Git |
|---|---|
| `actions/setup-java` | Pakai JDK lokal (`$JAVA_HOME/bin/java` atau `java` di PATH); versi diminta dicatat, versi terpasang yang dipakai; `JAVA_HOME` diset untuk step berikutnya. **Bila tidak ada JDK: step GAGAL dengan pesan jelas** — SB Git tidak pernah mengunduh toolchain. |
| `actions/setup-go` | Sama, dengan `go` di PATH. Bila tidak ada Go: step gagal dengan pesan jelas. |
| `actions/github-script` | JavaScript dijalankan di sandbox `node:vm` (tanpa `require`/`process`/`fetch`/`eval`, timeout 30 dtk) dengan `github.context` (event, ref, sha, repo, run, workflow, job) dan `core` (`info`/`warning`/`error`/`setFailed`/`setOutput`/`getInput`). Top-level `await` didukung. **`github.rest` dan `github.graphql` TIDAK didukung** — runner tidak punya token user; akses ke keduanya melempar error yang menjelaskan alternatifnya (`run:` + curl + PAT sebagai secret). Output `core.setOutput` hanya tampil di log (tidak ada plumbing output antar-step). |
| `./.github/actions/<nama>` | Action composite lokal (lihat §5). |

## 5. Action composite lokal — A-6

```yaml
# .github/actions/greet/action.yml
name: greet
inputs:
  who:
    default: world
runs:
  using: composite
  steps:
    - run: echo "hello ${{ inputs.who }}"
      shell: bash
```

```yaml
# pemakaian
- uses: ./.github/actions/greet
  with:
    who: moon
```

- Hanya `runs.using: composite` yang dijalankan. `node20`/`node12`/
  `docker` DITOLAK dengan pesan jelas (menjalankan JS pihak ketiga
  atau container Docker berada di luar cakupan runner self-hosted
  ini).
- Step composite berjalan di job pemanggil, dengan `inputs` dari
  `with:` pemanggil + default action, dan **TANPA secret pemanggil**
  (paritas GitHub: composite action tidak bisa membaca
  `${{ secrets.* }}` — secret harus diteruskan sebagai input `with:`).
  Input wajib yang tidak diberi menggagalkan step; `with:` yang tidak
  dikenal diabaikan dengan catatan di log.
- Composite boleh memanggil composite lain (maks. kedalaman 3) dan
  action bawaan; siklus ditolak dengan pesan jelas.
- Keamanan: hanya path `./.github/actions/<nama>` di repo yang sama
  yang dibaca (traversal `..` ditolak); action dari repo lain atau
  dari github.com tidak pernah diunduh/dijalankan.

## 6. Yang SENGAJA tidak dibuat

- **Eksekusi action pihak ketiga** (`uses: owner/repo@ref` apa pun
  di luar daftar bawaan + composite lokal): TIDAK PERNAH dijalankan.
  Action komunitas adalah kode arbitrer dari internet; runner
  self-hosted yang mengeksekusinya tanpa verifikasi adalah lubang
  keamanan. Sebagai gantinya step GAGAL dengan pesan yang menyebut
  apa yang didukung dan mengarahkan ke action composite lokal atau
  `run:`.
- **`docker/build-push-action` dan action Docker lain**: butuh daemon
  Docker di host runner + kredensial registry; di luar cakupan.
- **`github.rest`/`github.graphql` di github-script**: butuh token
  user; runner hanya punya runner token.
- **Backfill slot schedule yang terlewat** saat backend mati.
- **Run turunan terpisah untuk `workflow_call`** (lihat §3).

## 7. Knob environment

| Variabel | Default | Arti |
|---|---|---|
| `ACTIONS_SCHEDULE_ENABLED` | `1` | `0` mematikan penjadwal schedule |
| `ACTIONS_SCHEDULER_INTERVAL_MS` | `60000` | Interval tick penjadwal (min 5000) |
| `RUNNER_POLL_MS` | `5000` | Interval polling runner (lama) |
