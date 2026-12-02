#!/usr/bin/env bash
# Uji go/no-go #3 — Wildcard *.pages.sbmedia.my.id (GO / NO-GO JALUR A).
# Membuktikan: (a) wildcard diizinkan di paket saat ini (Hobby/Pro),
# (b) wildcard dihitung 1 slot kuota, (c) subdomain baru langsung HTTPS
# tanpa langkah apa pun.
#
# Langkah 1–4 MANUAL di dashboard Railway (SATU-SATUNYA langkah manual
# yang sah — domain milik platform sendiri, riset §3.4):
#   1. Catat jumlah domain terdaftar di service Pages SEBELUM
#      (dashboard Railway -> Settings -> Networking).
#   2. Tambah `*.pages.sbmedia.my.id` + `pages.sbmedia.my.id` via
#      dashboard. Salin 3 record DNS (CNAME wildcard, CNAME
#      _acme-challenge, TXT verifikasi) dan pasang di DNS sbmedia.my.id.
#   3. Catat counter SESUDAH: selisih harus +2 (wildcard 1 + apex 1).
#      Bila bukan +2, catat angka sebenarnya — asumsi "wildcard = 1 slot"
#      bisa salah.
#   4. Bila dashboard menolak wildcard ("not allowed on your plan"):
#      catat pesan persisnya — wildcard butuh Pro, keputusan naik paket
#      ada di user (JANGAN naikkan tanpa persetujuan).
#
# Skrip ini menjalankan langkah 5 (otomatis) setelah langkah 1–4 selesai:
#   TEST_SUBDOMAIN  mis. fikri-sbmedia-repo2.pages.sbmedia.my.id
#                    (repo uji KEDUA yang baru, belum pernah punya Pages)
#   EXPECT_TEXT     teks unik di index.html gh-pages repo uji kedua
#
# Exit: 0 = LULUS, 1 = GAGAL, 3 = TERBLOKIR (langkah manual belum dilakukan).
set -u
if [ -z "${TEST_SUBDOMAIN:-}" ] || [ -z "${EXPECT_TEXT:-}" ]; then
  cat <<'EOF'
TERBLOKIR — uji #3 butuh langkah manual dulu (tidak bisa diotomasi):
  1. Dashboard Railway (akun sakurabeatmedia@gmail.com, project
     gleaming-reprieve, service Pages): catat counter domain SEBELUM.
  2. Tambah *.pages.sbmedia.my.id + pages.sbmedia.my.id; pasang 3 record
     DNS yang diberikan Railway di DNS sbmedia.my.id; tunggu verifikasi.
  3. Catat counter SESUDAH (harap +2) dan sertifikat wildcard aktif.
  4. Buat repo uji KEDUA (baru) dengan gh-pages berisi teks unik.
  Lalu jalankan lagi dengan:
     TEST_SUBDOMAIN=<owner>-<repo2>.pages.sbmedia.my.id EXPECT_TEXT=<teks unik> $0
EOF
  exit 3
fi
echo "== curl https://$TEST_SUBDOMAIN/ (harap 200 + teks unik, TANPA langkah apa pun) =="
curl -s -I "https://$TEST_SUBDOMAIN/" | head -3
BODY=$(curl -s "https://$TEST_SUBDOMAIN/")
if echo "$BODY" | grep -q "$EXPECT_TEXT"; then
  echo "UJI #3: LULUS — repo baru langsung HTTPS tanpa langkah."
  exit 0
else
  echo "UJI #3: GAGAL — isi tidak cocok / tidak 200. Isi awal: $(echo "$BODY" | head -c 300)"
  exit 1
fi
