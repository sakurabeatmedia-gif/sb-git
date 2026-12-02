#!/usr/bin/env bash
# Uji go/no-go #1 — Host-rewrite Cloudflare -> Railway (GO / NO-GO JALUR B).
# Kriteria LULUS: A=200+isi repo benar; B=bukan isi repo uji;
# C=ditolak/tidak menyajikan repo uji; D=200+isi repo benar.
# SATU SAJA gagal -> jalur B = NO-GO.
#
# TIDAK membuat hostname / Worker sendiri: skrip ini hanya MEMERIKSA
# setup yang sudah dipasang operator. Yang dibutuhkan (env):
#   TEST_DOMAIN        mis. uji-domain.sbmedia.my.id (custom hostname CF)
#   CF_HOSTNAME_ID     id custom hostname di Cloudflare (untuk cek status)
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID
#   SBGIT_EDGE_SECRET  secret yang sama dengan di Railway + Worker
#   ORIGIN_HOST        default pages-origin.sbmedia.my.id
#   EXPECT_TEXT        teks unik di index.html repo uji, mis. UJI-HOST-REWRITE-OK-2026-12-02
#
# Exit: 0 = LULUS, 1 = GAGAL (jalur B NO-GO), 3 = TERBLOKIR (setup belum ada).
set -u
fail=0
need() { [ -n "${!1:-}" ] || { echo "BLOKIR: env $1 belum diset"; fail=1; }; }
need TEST_DOMAIN; need CF_HOSTNAME_ID; need CLOUDFLARE_API_TOKEN; need CLOUDFLARE_ZONE_ID
need SBGIT_EDGE_SECRET; need EXPECT_TEXT
ORIGIN_HOST="${ORIGIN_HOST:-pages-origin.sbmedia.my.id}"
if [ "$fail" -ne 0 ]; then
  cat <<'EOF'
TERBLOKIR — uji #1 butuh setup berikut (belum ada):
  1. Zona Cloudflare sbmedia.my.id aktif + for SaaS, fallback origin +
     CNAME target customers.sbmedia.my.id (operator, sekali, dashboard CF).
  2. Worker/Snippet rewrite Host -> pages-origin.sbmedia.my.id +
     X-SbGit-Original-Host + X-SbGit-Edge-Secret (operator, dashboard CF).
     Header HARUS kustom: Railway MENIMPA X-Forwarded-Host di setiap
     request, jadi header itu tidak bisa dipakai.
  3. pages-origin.sbmedia.my.id terdaftar sebagai custom domain di
     service Railway Pages (jalur C, 1 slot).
  4. SBGIT_EDGE_SECRET yang SAMA di Worker Cloudflare dan env Railway.
  5. Repo uji publik dengan gh-pages berisi EXPECT_TEXT, terdaftar
     sebagai custom hostname Cloudflare untuk TEST_DOMAIN.
  6. CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID (token dibuat pemilik
     akun di dash.cloudflare.com; JANGAN minta password akun).
EOF
  exit 3
fi

echo "== status Cloudflare $TEST_DOMAIN (keduanya harus active) =="
curl -s "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/custom_hostnames/$CF_HOSTNAME_ID" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" | head -c 2000; echo

echo "== A. Request normal lewat domain custom (harap 200 + $EXPECT_TEXT) =="
A=$(curl -s -i "https://$TEST_DOMAIN/" )
echo "$A" | head -5
echo "$A" | grep -q "$EXPECT_TEXT" && echo "A: OK" || { echo "A: GAGAL"; fail=1; }

echo "== B. curl langsung ke origin + X-SbGit-Original-Host palsu TANPA secret (harap BUKAN isi repo) =="
B=$(curl -s -i "https://$ORIGIN_HOST/" -H "X-SbGit-Original-Host: $TEST_DOMAIN")
echo "$B" | head -5
echo "$B" | grep -q "$EXPECT_TEXT" && { echo "B: GAGAL — impersonation berhasil!"; fail=1; } || echo "B: OK (tidak menyajikan repo uji)"

echo "== C. Host palsu langsung ke origin (harap ditolak Railway) =="
C=$(curl -s -i "https://$ORIGIN_HOST/" --resolve "$TEST_DOMAIN:443:127.0.0.1" -H "Host: $TEST_DOMAIN" 2>&1 | head -5)
echo "$C"
echo "$C" | grep -q "$EXPECT_TEXT" && { echo "C: GAGAL"; fail=1; } || echo "C: OK (tidak menyajikan repo uji; cara persis: curl --resolve, lihat output di atas)"

echo "== D. Secret benar + header benar, simulasi Worker (harap 200 + teks) =="
D=$(curl -s "https://$ORIGIN_HOST/" -H "X-SbGit-Original-Host: $TEST_DOMAIN" -H "X-SbGit-Edge-Secret: $SBGIT_EDGE_SECRET")
echo "$D" | grep -q "$EXPECT_TEXT" && echo "D: OK" || { echo "D: GAGAL"; fail=1; }

[ "$fail" -eq 0 ] && echo "UJI #1: LULUS" || echo "UJI #1: GAGAL — jalur B NO-GO (jalur C maks 20 domain jadi satu-satunya domain custom; percepat rencana keluar Railway)"
exit $fail
