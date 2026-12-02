# Code scanning + Dependabot — SB Git (ronde 6, P2-B; diperluas Tim SB Git Parity — Tim Security)

Tim SB Git Lanjutan. Dua fitur tab Security GitHub yang sebelumnya tidak
ada, diimplementasikan dengan cakupan yang **jujur dan berfungsi utuh** —
bukan tiruan penuh GitHub.

## 1. Code scanning (SAST-lite berbasis pola)

**Bukan CodeQL.** Pemindai SB Git adalah pencocokan pola regex per baris
pada tree sebuah ref. Ia tidak melakukan analisis data-flow / taint,
jadi bisa melewatkan bug nyata dan bisa menandai kode yang aman. Setiap
temuan adalah **alert yang harus ditinjau manusia** — bukan blokir push
(blokir push tetap milik secret scanning di pre-receive hook).

Jumlah aturan bawaan dilaporkan secara dinamis oleh
`GET .../security/code-scanning/rules` (`rules_count`) dan oleh
`GET .../security/overview` — jangan mengutip angka di dokumen ini
sebagai patokan; saat dokumen ini ditulis ada 64 aturan bawaan +
pola secret (lihat `backend/src/code-scan.ts`).

### Aturan bawaan (64 aturan + pola secret)

| Area | Contoh aturan |
|---|---|
| JS/TS | `eval()`, `new Function()`, `innerHTML =`, `document.write()`, SQL concatenation, `child_process.exec` dinamis, hash MD5/SHA-1, `Math.random()` untuk nilai keamanan, `setTimeout` string, `dangerouslySetInnerHTML`, assignment `__proto__`, deserialisasi tidak aman, SSRF (`fetch`/`axios` dengan URL rakitan), path traversal, open redirect, `shell: true`, ReDoS (nested quantifier), CORS wildcard |
| Python | `eval()/exec()`, `pickle.loads()`, `marshal.loads()`, `shelve.open()`, SQL f-string/`%`/`.format()`, `shell=True`, `os.system()`/`os.popen()`, `yaml.load()` tanpa SafeLoader, `verify=False`, SSL context tak terverifikasi, template injection (`render_template_string`), hash MD5/SHA-1, `random` untuk token, `debug=True`, ReDoS, SSRF (`urlopen`), `send_file()` dengan path rakitan, JWT `none` |
| Go | SQL concatenation / `fmt.Sprintf`, `exec.Command` dinamis, `InsecureSkipVerify`, `md5`/`sha1.New()`, `template.HTML`, `rand.Seed()` |
| Java | SQL concatenation, `readObject()` (deserialisasi), `Runtime.exec()` rakitan, `MessageDigest` MD5/SHA-1, `Math.random()` |
| Ruby | `eval()`, `system()` rakitan, `YAML.load()`, `URI.open` (SSRF) |
| PHP | `eval($)`, `unserialize($)`, fungsi shell dengan input, SQL concatenation, `include($)` |
| Shell | `eval`, `curl … | sh` |
| Rust | `Command::new(format!(...))` |
| C# | `SqlCommand` concatenation, `Process.Start` rakitan |
| C/C++ | `strcpy`/`strcat`/`sprintf`/`gets`, `system()` |
| Secret | Semua pola `SECRET_PATTERNS` (AWS key, private key, token GitHub/Slack, dsb.) — sebagai alert, bukan blokir |

Setiap aturan membawa `severity`, `cwe`, dan `message` yang berisi
penjelasan + rekomendasi perbaikan yang konkret.

### Pengurangan false positive

Aturan bawaan hanya cocok pada **kode asli**: kecocokan yang mulai di
dalam komentar baris/blok atau di dalam string literal dilewati
(mis. kata `eval` di komentar atau di string tidak lagi ditandai).
Pengecualian: pola secret (secret memang ada di dalam string) dan
aturan kustom (boleh sengaja mencocokkan komentar, mis. TODO/FIXME).
Pendeteksinya aproksimasi per baris (bukan parser penuh): literal
regex JS yang berisi `//` bisa terkecoh, dan pola tetap tidak melihat
aliran data — temuan tetap harus ditinjau manusia.

Daftar lengkap: `GET .../security/code-scanning/rules`.

### Aturan kustom

Repo boleh menambah `.sbgit/code-scanning.json` di root:

```json
{
  "patterns": [
    { "id": "no-todo-password", "name": "TODO about password",
      "pattern": "TODO.*password", "severity": "low",
      "message": "A TODO mentions a password — resolve it before shipping.",
      "extensions": [".js", ".py"] }
  ]
}
```

JSON tidak valid / regex tidak valid diabaikan dan dilaporkan di
`customRulesErrors` pada ringkasan scan, bukan menggagalkan scan.

### Kapan pemindaian jalan

- Otomatis saat push ke **default branch** (post-receive hook) dan saat
  commit/upload via web ke default branch (plumbing melewati hook, jadi
  dipicu eksplisit). Best-effort: kegagalan scan tidak pernah
  menggagalkan push/commit.
- Manual: `POST .../security/code-scanning/scan` (Write+, body `{ref?}`).

### Siklus hidup alert

- `open` → `dismissed` (alasan: `false-positive` / `wont-fix` /
  `used-in-tests`, via `PATCH .../code-scanning/alerts/:n`) → bisa
  `open` lagi (reopen). Alert yang sudah `dismissed` **tidak** dibuka
  lagi oleh pemindaian ulang.
- `fixed` diisi **otomatis** saat pemindaian ulang tidak lagi menemukan
  snippet yang sama (dedup per `rule_id + file_path + snippet`, jadi
  pergeseran nomor baris tidak membuat duplikat).
- Batas scan: maks 300 file, 200 KB/file; direktori `node_modules`,
  `vendor`, `dist`, `build`, `target`, `__pycache__`, dsb. dilewati;
  lockfile dan file `.min.js` dilewati; baris > 2000 karakter dilewati.

## 2. Dependabot (basis data advisory bawaan)

**Bukan GitHub Advisory Database.** SB Git memakai daftar kurasi di
`backend/src/advisories-data.json` (100+ entri CVE/GHSA/RUSTSEC publik,
6 ekosistem — jumlah persisnya dilaporkan secara dinamis oleh
`GET .../security/dependabot/database` dan `GET .../security/overview`,
jangan mengutip angka di dokumen ini sebagai patokan). Scan yang bersih
berarti "tidak ada kecocokan di daftar kurasi ini", **bukan** "tidak ada
kerentanan yang diketahui".

- Cakupan: npm, pip, go, cargo, composer, rubygems. Versi yang
  dicocokkan adalah versi yang **dideklarasikan di manifest**
  (`package.json`, `requirements.txt`, `go.mod`, `Cargo.toml`,
  `composer.json`, `Gemfile`) — lockfile tidak di-resolve.
  `composer.json`: paket platform (`php`, `ext-*`, `lib-*`) dilewati.
  `Gemfile`: hanya argumen versi pertama tiap `gem` dibaca; `gem`
  tanpa versi tidak pernah cocok dengan advisory.
- Pencocokan rentang mendukung `<`, `<=`, `>`, `>=`, `=`, `^`, `~`,
  koma/spasi (AND), dan `||` (OR).
- Update basis data: edit `backend/src/advisories-data.json` lalu restart
  backend. API `GET .../security/dependabot/database` melaporkan jumlah
  entri + tanggal update secara jujur. Semua entri memakai ID CVE/GHSA/
  RUSTSEC publik yang nyata — tidak ada ID karangan.

### Kapan pemindaian jalan

Sama seperti code scanning: otomatis saat push ke default branch, dan
manual via `POST .../security/dependabot/scan` (Write+).

### Siklus hidup alert

Sama seperti code scanning: `open` → `dismissed` (alasan sama) →
reopen; `fixed` otomatis saat dependensi tidak lagi cocok dengan
advisory (versi dinaikkan atau dependensi dihapus).

### Fix PR otomatis

`POST .../security/dependabot/alerts/:n/fix` (Write+) membuat branch
`dependabot/<ecosystem>/<paket>-<versi-perbaikan>`, menaikkan versi di
manifest (penggantian teks yang ditargetkan — prefix `^`/`~` dipertahankan,
file tidak diformat ulang), lalu membuka PR sebagai pengguna yang
meminta. Bila PR perbaikan yang masih terbuka sudah ada untuk alert
yang sama, endpoint mengembalikan PR itu (tidak membuat duplikat).
Bila bump tidak bisa dilakukan dengan aman (paket/versi tidak ditemukan
di manifest), endpoint menjawab 400 dan perbaikan harus manual.

## 3. Endpoint (ringkas)

| Endpoint | Keterangan |
|---|---|
| `GET .../security/code-scanning/rules` | Daftar aturan + `rules_count` + format aturan kustom |
| `GET .../security/code-scanning/alerts?state=&severity=&rule=` | Daftar alert (default ref = default branch) |
| `GET .../security/code-scanning/alerts/:n` | Detail alert |
| `PATCH .../security/code-scanning/alerts/:n` | `{state: open\|dismissed, dismissed_reason?}` (Write+) |
| `POST .../security/code-scanning/scan` | `{ref?}` — jalankan scan (Write+) |
| `GET .../security/dependabot/database` | Metadata basis data advisory (`entries`, `ecosystems`, `updated`) |
| `GET .../security/dependabot/alerts?state=&severity=&ecosystem=` | Daftar alert |
| `GET .../security/dependabot/alerts/:n` | Detail alert |
| `PATCH .../security/dependabot/alerts/:n` | Dismiss/reopen (Write+) |
| `POST .../security/dependabot/scan` | `{ref?}` — jalankan scan (Write+) |
| `POST .../security/dependabot/alerts/:n/fix` | Buat fix PR (Write+) — juga untuk composer/rubygems |

`GET .../security/overview` kini melaporkan `code_scanning: {enabled:
true, open_alerts}` (dengan `engine` yang menyebut jumlah aturan
bawaan) dan `dependabot: {enabled: true,
advisory_db_entries, advisory_db_updated, open_alerts}` (dengan
`engine` yang menyebut jumlah entri basis data).

## 4. Yang belum ada (sisa, jujur)

- **CodeQL / analisis data-flow**: tidak ada. Pemindai pola tidak bisa
  melacak aliran data (mis. input pengguna → query SQL lewat variabel).
- **SARIF upload** (hasil scanner eksternal): tidak ada.
- **Advisory feed eksternal** (GitHub Advisory DB / OSV): tidak ada —
  basis data bawaan harus diperbarui manual. Cakupannya juga tidak
  merata: npm dan pip luas, go/cargo/composer/rubygems tipis (hanya
  paket-paket paling terkenal) — banyak CVE nyata tetap terlewat.
- **Dependabot version updates terjadwal** (PR bump otomatis berkala):
  tidak ada — fix PR hanya dibuat atas permintaan per alert.
- **Code scanning untuk PR** (alert pada head branch PR): pemindaian
  hanya menyimpan alert per ref; alert branch non-default bisa dilihat
  dengan `?ref=refs/heads/<branch>`, tapi tidak ada tampilan khusus di
  halaman PR.
- **False positive yang tersisa**: filter komentar/string adalah
  aproksimasi per baris — literal regex JS yang berisi `//` bisa
  terkecoh, dan aturan yang memang butuh konteks (mis. `shell: true`
  dengan perintah tetap, `Math.random()` untuk non-keamanan) tetap
  ditandai. Aturan `js-redos-nested-quantifier` / `py-redos-*` hanya
  mengenali pola `(x+)+` yang sederhana, bukan semua ReDoS.
- **Gemfile**: hanya argumen versi pertama yang dibaca; batas atas
  (`< 2.0` kedua) diabaikan, jadi fix PR menaikkan ke versi perbaikan
  tanpa memeriksa batas atas itu.
- **Lockfile**: tidak di-resolve — versi yang dicocokkan adalah versi
  yang dideklarasikan di manifest, bukan versi yang benar-benar
  ter-install.
