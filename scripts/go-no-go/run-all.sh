#!/usr/bin/env bash
# Runner 5 uji go/no-go domain custom SB Git.
# Menjalankan test-1..test-5 berurutan, merangkum status tiap uji.
# Exit code tiap skrip: 0 = LULUS, 1 = GAGAL, 3 = TERBLOKIR.
# Variabel env diteruskan apa adanya (lihat tiap skrip untuk daftarnya).
# TIDAK mencoba mendapatkan kredensial apa pun.
set -u
DIR="$(dirname "$0")"
declare -A R
for n in 1 2 3 4 5; do
  case $n in
    1) name="Host-rewrite Cloudflare->Railway (jalur B)";;
    2) name="API Railway customDomainCreate (jalur C)";;
    3) name="Wildcard *.pages.sbmedia.my.id (jalur A)";;
    4) name="Apex di murah.co.id (sbmedia.my.id)";;
    5) name="Status Cloudflare dua lapis (polling)";;
  esac
  echo "================ uji #$n — $name ================"
  "bash" "$DIR/test-$n-"*.sh
  rc=$?
  case $rc in
    0) st="LULUS";; 1) st="GAGAL";; 3) st="TERBLOKIR";; *) st="RC=$rc";;
  esac
  R[$n]="$st"
  echo "=> uji #$n: $st"
  echo
done
echo "================ RINGKASAN ================"
overall=0
for n in 1 2 3 4 5; do echo "uji #$n: ${R[$n]}"; [ "${R[$n]}" = "LULUS" ] || overall=1; done
echo
echo "Aturan: satu uji GAGAL = jalurnya ditunda dan dilaporkan apa adanya."
echo "Khusus uji #1: bila Host-rewrite gagal, jalur B (Cloudflare SaaS)"
echo "DITUNDA, jalur C (maks 20 domain) jadi satu-satunya domain custom"
echo "sementara, dan rencana keluar Railway dipercepat."
echo
echo "Uji logika lokal (tanpa kredensial, butuh backend lokal + DB uji):"
echo "  bash scripts/go-no-go/test-local-host-resolution.sh"
echo "  ./backend/node_modules/.bin/tsx scripts/go-no-go/test-local-provider-mocks.ts"
[ "$overall" -eq 0 ] && echo "run-all: SEMUA LULUS" || echo "run-all: ADA UJI BELUM LULUS (exit 1)"
exit $overall
