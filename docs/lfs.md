# Git LFS — SB Git (Tim SB Git Parity, N-11)

SB Git mengimplementasikan Git LFS Batch API ala GitHub (transfer
`"basic"`), Lock API, dan penyimpanan objek content-addressable.
Tidak ada dependensi baru: hanya built-in Node.

## Endpoint

| Metode | Path | Auth |
|---|---|---|
| `POST` | `/:owner/:repo.git/info/lfs/objects/batch` | baca (download) / tulis (upload, verify) |
| `PUT` | `/:owner/:repo.git/info/lfs/objects/:oid` | tulis |
| `GET` | `/:owner/:repo.git/info/lfs/objects/:oid` | baca |
| `GET` | `/:owner/:repo.git/info/lfs/locks` | baca |
| `POST` | `/:owner/:repo.git/info/lfs/locks` | tulis |
| `POST` | `/:owner/:repo.git/info/lfs/locks/:id/unlock` | tulis |
| `POST` | `/:owner/:repo.git/info/lfs/locks/verify` | baca |

Auth SAMA seperti transport git HTTPS: HTTP Basic (username bebas,
password = personal access token `sbgit_pat_…`) atau Bearer JWT/PAT.
Aturan oracle repo privat sama: tanpa hak baca, jawab 404 (atau 401
+ `WWW-Authenticate` bila tanpa kredensial sama sekali).

Batch API mengikuti spesifikasi git-lfs:

- `POST …/objects/batch` dengan `Content-Type:
  application/vnd.git-lfs+json`, body `{operation: "upload" |
  "download" | "verify", objects: [{oid, size}], transfers: ["basic"]}`.
  Jawaban: `{transfer: "basic", objects: [{oid, size, authenticated,
  actions: {upload|download: {href, expires_in: 86400}}}]}`, atau
  per objek `{error: {code: 404, message}}` bila objek belum ada
  (download/verify), `{error: {code: 422, …}}` bila oid/size tidak
  valid.
- `PUT` upload mengirim raw bytes (`Content-Type:
  application/octet-stream`). Server memverifikasi SHA-256 isi sama
  dengan `:oid`, lalu menyimpan. Jawaban `200 {oid, size}`; `400`
  bila hash tidak cocok; `413` bila melewati batas per objek; `403`
  bila kuota repo habis.
- `GET` download mengembalikan `application/octet-stream` + header
  `Content-Length`; `404` bila objek belum ada.

Lock API mengikuti spesifikasi git-lfs (`POST …/locks` dengan
`{path, ref: {name}}`, duplikat → `409`; unlock oleh bukan pemilik
butuh `{force: true}`; `POST …/locks/verify` mengembalikan
`{ours, theirs}`).

## Penyimpanan

Objek disimpan di bawah `LFS_DIR` (default: `<data>/lfs`, sejajar
dengan `<data>/repos`), per repo:

```
<lfs>/<repoId>/<oid[0:2]>/<oid[2:4]>/<oid>
<lfs>/<repoId>/locks.json
```

`<repoId>` adalah UUID repo di database — bukan nama owner/repo —
sehingga aman dari path traversal dan stabil saat repo di-rename /
di-transfer. Penulisan atomik (tulis file sementara lalu `rename`).

Pointer file (`.gitattributes` dengan `filter=lfs`) disimpan sebagai
blob git biasa oleh klien — server TIDAK menulis ulang pointer, dan
`git clone` tanpa klien git-lfs menerima pointer apa adanya (tanpa
smudge). Objek besar hanya lewat Batch API.

## Batas

| Batas | Nilai | Keterangan |
|---|---|---|
| Per objek | 2 GiB | Paritas GitHub (file LFS maks 2 GB) |
| Total per repo | 10 GiB | Dihitung dari semua objek di `data/lfs/<repoId>` |
| Per permintaan batch | 1000 objek | |

## Keterbatasan yang diketahui (jujur)

1. **Upload di-buffer di memori.** Parser `application/octet-stream`
   milik `routes/repos.ts` (dipakai juga upload release) membaca
   seluruh body sebelum handler jalan; Fastify menolak parser kedua
   untuk content type yang sama. Jadi objek 2 GiB butuh ~2 GiB RAM
   saat upload — pada host kecil, batas praktisnya lebih rendah dari
   2 GiB. Perbaikan ke depan: streaming upload butuh parser
   octet-stream tunggal yang mengembalikan stream (dan mengubah jalur
   upload release).
2. **Tidak ada penolakan push blob besar non-pointer.** Itu hidup di
   pre-receive hook (`src/git-hook.ts`), di luar berkas yang boleh
   disentuh tim ini. Saat ini push blob besar tanpa pointer masih
   lolos; yang ada hanya Batch API + penyimpanan objeknya. Hook perlu
   menambahkan: tolak blob > 100 MiB yang bukan pointer LFS dengan
   pesan mengarahkan ke LFS.
3. **Klien git-lfs tidak diuji end-to-end.** Binari `git-lfs` tidak
   ada di mesin uji; yang diuji adalah perilaku server yang dipakai
   klien itu (Batch API + PUT/GET + pointer sebagai blob + auth).
   Smudge/filter otomatis oleh klien belum terverifikasi di sini.

## Tes

- `backend/tests/lfs.test.ts` — pointer, penyimpanan, kuota, locks
  (murni, tanpa DB): 37 cek.
- `backend/tests/lfs-e2e.test.ts` — Batch API + PUT/GET + locks +
  alur pointer git sungguhan (clone → pointer → push → clone) +
  endpoint verifikasi commit, melawan server sungguhan + Postgres
  lokal (butuh `DATABASE_URL`; lihat header berkas).
