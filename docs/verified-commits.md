# Badge "Verified" pada commit (Tim SB Git Parity, T-8)

Commit yang ditandatangani GPG menampilkan badge ala GitHub di daftar
commit, detail commit, dan baris commit terbaru di halaman repo:

- **✓ Verified** (hijau) — tanda tangan valid dari kunci GPG yang
  terdaftar pada pemilik commit.
- **Unverified** (kuning) — ada tanda tangan, tapi tidak cocok /
  tidak dikenal / rusak / kedaluwarsa / dicabut.
- **Tanpa badge** — commit tidak bertanda tangan.

## Endpoint

| Metode | Path | Auth |
|---|---|---|
| `GET` | `/api/v1/repos/:owner/:repo/git/commits/:sha/verification` | baca repo |
| `GET` | `/api/v1/repos/:owner/:repo/git/commits/verification?ref=&author=&path=&limit=` | baca repo |

Keduanya mengembalikan `{sha, status, fingerprint, signer}` —
`status` salah satu dari `"verified" | "unverified" | "unsigned"`,
`fingerprint` kunci penanda tangan (40-hex, bila ada tanda tangan),
`signer` nama penanda tangan. Endpoint batch (maks 50 commit)
dipakai halaman daftar commit; endpoint tunggal dipakai detail commit
dan baris commit terbaru. Repo privat tanpa hak baca dijawab 404
(aturan oracle yang sama dengan endpoint git lain).

Kedua rute didaftarkan di `backend/src/routes/git.ts`
(`registerGitRoutes`, sudah dipanggil `index.ts` untuk HTTP + HTTPS)
supaya tim ini tidak menyentuh `routes/repos.ts`.

## Cara verifikasi bekerja

`verifyCommitSignature()` di `backend/src/git.ts`:

1. SHA commit divalidasi (`/^[0-9a-f]{40}$/` atau 64-hex) SEBELUM
   diteruskan ke `git`/`gpg`; argumen selalu lewat `execFile`
   (tanpa shell).
2. Kunci publik PGP milik pemilik commit diambil dari tabel
   `gpg_keys` — pemilik dicocokkan via **email author commit**
   (`git log --format=%ae`), bukan via username/label.
3. Kunci-kunci itu diimpor ke **GNUPGHOME sementara** yang dibuat
   khusus untuk panggilan ini, lalu git memverifikasi dengan keyring
   itu saja. Keyring sistem server TIDAK ikut dihitung, dan direktori
   sementara selalu dibersihkan (`finally`).
4. Keputusan:
   - `%G? = N` → `"unsigned"`.
   - `git verify-commit` keluar 0 → `"verified"`. Ini berarti gpg
     berhasil memverifikasi signature memakai kunci dari keyring
     sementara — yang isinya HANYA kunci terdaftar pemilik commit.
   - Selain itu (tanda tangan ada tapi verifikasi gagal) →
     `"unverified"`.

Catatan penting soal `%G?`: nilai `"G"` saja TIDAK dipakai sebagai
syarat verified. Kunci yang baru diimpor tanpa trust dilaporkan git
sebagai `"U"` (good signature, unknown validity) walau signaturenya
sah secara kriptografi — GitHub pun tidak memakai trust keyring
lokal, melainkan "apakah kunci ini terdaftar pada user itu". Jadi
`"U"` + `verify-commit` rc 0 = verified di sini; `"U"` karena kunci
tidak ada di keyring sama sekali = `verify-commit` gagal =
unverified.

Bila binari `gpg` tidak ada di server, status menjadi
`"unverified"` dengan field `error` terisi (bukan crash).

## Dashboard

- `dashboard/src/components/VerifiedBadge.tsx` — komponen murni
  (tampilan saja; status dihitung server). `unsigned` tidak merender
  apa pun.
- `dashboard/src/pages/GitPages.tsx` — daftar commit (batch) +
  detail commit (tunggal).
- `dashboard/src/pages/RepoCode.tsx` — baris commit terbaru di
  halaman repo (tunggal; edit minimal, 1 fetch + 1 render).

## Tes

- `backend/tests/verified-commit.test.ts` — repo git sungguhan +
  kunci GPG uji di GNUPGHOME terisolasi (tanpa DB): signed +
  terdaftar → verified; biasa → unsigned; isi diubah setelah sign
  → unverified; kunci lain tak terdaftar → unverified; SHA tidak
  valid / commit tak dikenal → throw: 14 cek.
- `backend/tests/lfs-e2e.test.ts` — endpoint verifikasi (tunggal +
  batch) melawan server sungguhan, termasuk commit signed yang
  di-push lewat git CLI dan kunci yang didaftarkan via API
  `POST /api/v1/settings/gpg-keys`.
