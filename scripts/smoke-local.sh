#!/usr/bin/env bash
# Smoke test lokal backend domain custom SB Git (TANPA kredensial eksternal).
#
# Pemakaian (dari clone yang sudah diterapkan staging ini):
#   scripts/go-no-go/../smoke-local.sh [PATH_CLONE]
#   default PATH_CLONE = ~/workspace/sb-git
#
# Langkah:
#   1. tsc --noEmit (typecheck backend).
#   2. smoke-pure.ts (fungsi murni, tanpa DB/jaringan).
#   3. smoke-http.ts (butuh Postgres + migrasi 006; SKIP bila tidak ada).
#
# TIDAK memakai token Railway/Cloudflare dan TIDAK menyentuh DNS.
set -u
CLONE="${1:-$HOME/workspace/sb-git-domains-apply}"
BACKEND="$CLONE/backend"

echo "== smoke-local: clone=$CLONE"
[ -d "$BACKEND" ] || { echo "FAIL: $BACKEND tidak ada"; exit 1; }
cd "$BACKEND" || exit 1

[ -d node_modules ] || { echo "FAIL: node_modules belum ada — jalankan 'npm install' di backend/ dulu"; exit 1; }
for f in src/domains/host.ts src/domains/railway.ts src/domains/cloudflare.ts src/domains/domain-sync.ts src/routes/domains.ts migrations/006_custom_domains.sql scripts/smoke-pure.ts scripts/smoke-http.ts; do
  [ -f "$f" ] || { echo "FAIL: $f belum diterapkan ke clone (lihat staging README cara apply)"; exit 1; }
done

echo "== [1/3] tsc --noEmit"
npx tsc -p tsconfig.json --noEmit
TSC_RC=$?
[ $TSC_RC -ne 0 ] && { echo "FAIL: tsc gagal (rc=$TSC_RC)"; exit $TSC_RC; }
echo "tsc: OK"

echo "== [2/3] smoke-pure.ts (tanpa DB)"
npx tsx scripts/smoke-pure.ts
PURE_RC=$?
[ $PURE_RC -ne 0 ] && { echo "FAIL: smoke-pure gagal (rc=$PURE_RC)"; exit $PURE_RC; }

echo "== [3/3] smoke-http.ts (butuh Postgres + migrasi 006; SKIP bila tidak ada)"
npx tsx scripts/smoke-http.ts
HTTP_RC=$?
if [ $HTTP_RC -eq 3 ]; then
  echo "smoke-http: SKIP (alasan di atas) — bukan gagal"
elif [ $HTTP_RC -ne 0 ]; then
  echo "FAIL: smoke-http gagal (rc=$HTTP_RC)"
  exit $HTTP_RC
fi

echo
echo "SMOKE-LOCAL: OK (tsc + pure lolos; http lolos atau ter-skip karena tidak ada DB lokal)"
