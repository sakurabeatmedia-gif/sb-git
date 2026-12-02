#!/usr/bin/env bash
# Uji go/no-go #1 + #3 — LOGIKA LOKAL (tanpa kredensial).
# Menjalankan matriks curl terhadap backend SB Git LOKAL (bukan Railway /
# Cloudflare) dengan DB uji + bare repo uji, untuk membuktikan logika
# host-resolution di backend/src/domains/host.ts + catch-all index.ts:
#   #1: X-SbGit-Original-Host hanya dipakai bila X-SbGit-Edge-Secret cocok;
#       tanpa secret / secret salah -> 404 fail-closed (bukan isi repo);
#       X-Forwarded-Host TIDAK PERNAH dibaca (Railway menimpanya).
#   #3: Host <owner>-<repo>.pages.sbmedia.my.id di-resolve lewat pencocokan
#       slug PERSIS di SQL (D4), hanya repo publik; repo privat -> 404.
#
# Env:
#   BASE_URL    default http://127.0.0.1:3101
#   EDGE_SECRET secret uji yang sama dengan env backend lokal
#   (nilai default di bawah HANYA untuk backend uji lokal ini — bukan secret produksi)
# Prasyarat: backend lokal jalan dengan DB uji (lihat go-no-go-tests.md
# hasil uji 2026-12-02) ATAU jalankan dulu: backend tsx src/index.ts
# dengan DATABASE_URL test + REPOS_DIR bare repo uji.
#
# Exit: 0 = semua kasus lokal LULUS, 1 = ada yang GAGAL.
# CATATAN: uji ini TIDAK membuktikan ujung-ke-ujung live (Worker
# Cloudflare -> Railway). Uji live #1 tetap TERBLOKIR sampai zona +
# Worker + secret + pages-origin terpasang (lihat test-1-host-rewrite.sh).
set -u
BASE_URL="${BASE_URL:-http://127.0.0.1:3101}"
EDGE_SECRET="${EDGE_SECRET:-test-edge-secret-gonogo-2026-12-02}"
ORIGIN="pages-origin.sbmedia.my.id"
pass=0; fail=0
check() { # $1=nama $2=harapan("200+TEKS" | "404-site-not-found" | "bukan-repo") $3..=curl args
  local name="$1" expect="$2"; shift 2
  local out code
  out=$(curl -s -i "$@" "$BASE_URL/" 2>&1)
  code=$(echo "$out" | head -1 | grep -o "[0-9]\{3\}" | head -1)
  local ok=0
  case "$expect" in
    200+*) local txt="${expect#200+}"; [ "$code" = "200" ] && echo "$out" | grep -q "$txt" && ok=1;;
    404-site-not-found) [ "$code" = "404" ] && echo "$out" | grep -q "Site not found" && ok=1;;
    bukan-repo) echo "$out" | grep -q "UJI-HOST-REWRITE-OK" || echo "$out" | grep -q "UJI-WILDCARD-OK" || ok=1;;
  esac
  if [ "$ok" -eq 1 ]; then echo "PASS  $name (HTTP $code)"; pass=$((pass+1));
  else echo "FAIL  $name (HTTP $code) -- harap $expect"; echo "$out" | head -8; fail=$((fail+1)); fi
}

echo "== Uji #1 lokal — host-resolution + secret =="
check "1A Worker simulasi (secret benar + Original-Host uji-domain)" "200+UJI-HOST-REWRITE-OK-2026-12-02" \
  -H "Host: $ORIGIN" -H "X-SbGit-Original-Host: uji-domain.sbmedia.my.id" -H "X-SbGit-Edge-Secret: $EDGE_SECRET"
check "1B Spoof tanpa secret (Original-Host tanpa secret)" "404-site-not-found" \
  -H "Host: $ORIGIN" -H "X-SbGit-Original-Host: uji-domain.sbmedia.my.id"
check "1B2 Spoof secret salah" "404-site-not-found" \
  -H "Host: $ORIGIN" -H "X-SbGit-Original-Host: uji-domain.sbmedia.my.id" -H "X-SbGit-Edge-Secret: secret-salah"
check "1X X-Forwarded-Host diabaikan (meski secret benar)" "bukan-repo" \
  -H "Host: $ORIGIN" -H "X-Forwarded-Host: uji-domain.sbmedia.my.id" -H "X-SbGit-Edge-Secret: $EDGE_SECRET"
check "1E Secret benar, hostname tidak terdaftar" "404-site-not-found" \
  -H "Host: $ORIGIN" -H "X-SbGit-Original-Host: lain.example.com" -H "X-SbGit-Edge-Secret: $EDGE_SECRET"
check "1C-lokal Host custom langsung (tanpa header edge)" "200+UJI-HOST-REWRITE-OK-2026-12-02" \
  -H "Host: uji-domain.sbmedia.my.id"

echo "== Uji #3 lokal — wildcard subdomain =="
check "3A fikri-sbmedia-repo2.pages.sbmedia.my.id" "200+UJI-WILDCARD-OK-2026-12-02" \
  -H "Host: fikri-sbmedia-repo2.pages.sbmedia.my.id"
check "3B slug strip-ganda fikri-sbmedia-sbmedia-website (D4)" "200+UJI-HOST-REWRITE-OK-2026-12-02" \
  -H "Host: fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id"
check "3C repo privat via wildcard -> 404" "404-site-not-found" \
  -H "Host: fikri-sbmedia-privat1.pages.sbmedia.my.id"
check "3D subdomain tidak ada -> 404" "404-site-not-found" \
  -H "Host: tidakada.pages.sbmedia.my.id"
check "3E pages.sbmedia.my.id (apex suffix) bukan Pages" "bukan-repo" \
  -H "Host: pages.sbmedia.my.id"
check "3F git.sbmedia.my.id = host aplikasi (bukan Pages)" "bukan-repo" \
  -H "Host: git.sbmedia.my.id"

echo
echo "Lokal #1+#3: PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ] && echo "UJI #1+#3 (logika lokal): LULUS — uji live tetap butuh kredensial/setup (lihat test-1/3-host-rewrite.sh)." || echo "UJI #1+#3 (logika lokal): GAGAL"
exit $fail
