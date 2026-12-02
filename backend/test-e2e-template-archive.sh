#!/bin/bash
# SB Git E2E — R-7 repo template + R-8 arsip repo (Tim SB Git Parity).
#
# Menjalankan backend sungguhan (HTTP 3001) dengan database + REPOS_DIR
# throwaway, lalu menguji lewat curl dan git CLI sungguhan:
#   R-7: tandai template -> generate -> isi sama, riwayat baru 1 commit,
#        generate dari non-template ditolak, duplikat ditolak, generate
#        ke org, bit executable + symlink dipertahankan.
#   R-8: arsip -> push ditolak (pre-receive hook), commit web ditolak,
#        upload + buat branch ditolak, baca/clone tetap jalan;
#        unarsip -> tulis bisa lagi.
#
# Pemakaian:  cd backend && npm run build && bash test-e2e-template-archive.sh
# Isolation: pola test-e2e.sh — database fresh `sbgit_tplarch_e2e` dan
# REPOS_DIR/RELEASES_DIR di /tmp; database seed/produksi tidak disentuh.
# Butuh DATABASE_URL (env atau backend/.env) yang menunjuk database
# maintenance yang bisa CREATE DATABASE, dan port 3001 bebas.
# Keluar non-zero bila ada langkah yang gagal.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
# Port bisa di-override (PORT=3101 ...) supaya beberapa tim parity bisa
# menjalankan E2E-nya paralel — backend baca PORT dari env (env.ts).
PORT="${PORT:-3001}"
BASE="http://127.0.0.1:$PORT"
WORK="$(mktemp -d /tmp/sbgit-tplarch-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>
  local name="$1"; shift
  if "$@" >"$WORK/last.out" 2>"$WORK/last.err"; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name"
    echo "FAIL: $name"
    echo "--- stdout:"; sed 's/^/    /' "$WORK/last.out" | head -20
    echo "--- stderr:"; sed 's/^/    /' "$WORK/last.err" | head -20
  fi
}

expect() { # expect <name> <http-code> <curl-args...>
  local name="$1"; local want="$2"; shift 2
  local code
  code=$(curl -s -o "$WORK/resp.json" -w "%{http_code}" "$@") || code="000"
  if [ "$code" = "$want" ]; then
    PASS=$((PASS+1)); echo "PASS: $name (HTTP $code)"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name (wanted HTTP $want, got $code)"
    echo "FAIL: $name (wanted HTTP $want, got $code)"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}

jget() { jq -r "$2" "$1" 2>/dev/null; }

cleanup() {
  if [ -n "${BACKEND_PID:-}" ]; then kill "$BACKEND_PID" 2>/dev/null; wait "$BACKEND_PID" 2>/dev/null; fi
  if [ -n "${E2E_MAINT_URL:-}" ] && [ -n "${E2E_DB:-}" ]; then
    psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" 2>/dev/null || true
  fi
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  [ -n "${E2E_RELEASES_DIR:-}" ] && rm -rf "$E2E_RELEASES_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }

# --- isolasi DB (pola test-e2e.sh) ---
E2E_DB="sbgit_tplarch_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-tplarch-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-tplarch-e2e-releases-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ] && [ -f "$BACKEND/.env" ]; then
  DATABASE_URL=$(grep -E '^DATABASE_URL=' "$BACKEND/.env" | head -1 | cut -d= -f2-)
fi
[ -n "${DATABASE_URL:-}" ] || { echo "FAIL: DATABASE_URL tidak diset (env atau backend/.env) — menolak jalan tanpa DB."; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: DATABASE_URL tidak bisa diparse."; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: could not create isolated test database \"$E2E_DB\"."
  sed 's/^/  /' "$WORK/createdb.out" | head -10
  exit 1
fi
echo "== isolated test database: $E2E_DB (fresh) | REPOS_DIR: $E2E_REPOS_DIR =="

# Migrasi (termasuk 013_repo_template_archive.sql — dinomori ulang saat
# integrasi karena 011 sudah dipakai migrasi user-projects) ke DB throwaway.
# Secret JWT dibuat di sini (bukan sesaat sebelum start backend) karena
# env.ts menuntut ADMIN_JWT_SECRET >=32 karakter saat import — migrate
# pun gagal tanpanya.
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
fi
export ADMIN_JWT_SECRET
DATABASE_URL="$E2E_DATABASE_URL" npx tsx src/migrate.ts >"$WORK/migrate.out" 2>&1 \
  || { echo "FAIL: migrasi gagal"; cat "$WORK/migrate.out"; exit 1; }
grep -q "013_repo_template_archive.sql" "$WORK/migrate.out" && echo "PASS: migrasi 013 diterapkan" && PASS=$((PASS+1)) \
  || { echo "FAIL: migrasi 013 tidak ada di log"; FAIL=$((FAIL+1)); }

echo "== starting backend (PORT $PORT) =="
if ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  echo "FAIL: port $PORT sudah dipakai — hentikan dulu proses yang memilikinya, atau jalankan dengan PORT lain (mis. PORT=3101)."; exit 1
fi
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  export ADMIN_JWT_SECRET
fi
PORT=$PORT DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" RATE_LIMIT_GLOBAL=10000 node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"

SUFFIX="$(date +%s)"
USER="tpl$SUFFIX"
EMAIL="tpl$SUFFIX@example.com"
PW="tpl-password-123"

expect "signup alice" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER\",\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
TOKEN=$(jget "$WORK/resp.json" '.token')
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "FAIL: no token from signup"; exit 1; }

expect "signup bob (non-owner)" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"bob$SUFFIX\",\"email\":\"bob$SUFFIX@example.com\",\"password\":\"bob-password-123\"}"
BOB_TOKEN=$(jget "$WORK/resp.json" '.token')

expect "create PAT" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"e2e","scopes":["repo"]}'
PAT=$(jget "$WORK/resp.json" '.token')
AUTH_HEADER="Authorization: Bearer $PAT"

# ---------------- R-7: template ----------------
expect "create repo tpl (init README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"tpl","description":"Template repo","visibility":"public","init_readme":true}'

# Isi template lewat git sungguhan: file biasa + subdir + executable + symlink.
step "clone tpl via HTTP" git clone -q "$BASE/$USER/tpl.git" "$WORK/tpl"
step "isi template: app.js + run.sh (exec) + symlink" bash -c "
  cd '$WORK/tpl' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && mkdir -p src && printf 'console.log(1);\n' > src/app.js \
  && printf '#!/bin/sh\necho hi\n' > run.sh && chmod +x run.sh \
  && ln -s src/app.js link.js \
  && git add -A && git commit -qm 'Add app files' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q origin main"
expect "tandai tpl sebagai template (PATCH is_template)" 200 -X PATCH "$BASE/api/v1/repos/$USER/tpl" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"is_template":true}'
step "GET tpl is_template=true" bash -c "curl -s '$BASE/api/v1/repos/$USER/tpl' | grep -q '\"is_template\":true'"

expect "generate from-tpl dari tpl" 201 -X POST "$BASE/api/v1/repos/$USER/tpl/generate" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"from-tpl","description":"Generated","visibility":"public"}'
step "GET from-tpl is_template=false (tidak diwarisi)" bash -c "curl -s '$BASE/api/v1/repos/$USER/from-tpl' | grep -q '\"is_template\":false'"
step "clone from-tpl via HTTP" git clone -q "$BASE/$USER/from-tpl.git" "$WORK/from-tpl"
step "generate: isi sama (README + src/app.js + run.sh + link.js)" bash -c "
  cd '$WORK/from-tpl' && [ -f README.md ] && [ -f src/app.js ] && [ -f run.sh ] && [ -L link.js ] \
  && grep -q 'console.log(1);' src/app.js && [ -x run.sh ]"
step "generate: riwayat baru, tepat 1 commit 'Initial commit'" bash -c "
  cd '$WORK/from-tpl' && [ \"\$(git rev-list --count HEAD)\" = '1' ] && git log --format=%s -1 | grep -qx 'Initial commit'"
step "generate: commit template TIDAK ikut (pesan 'Add app files' tidak ada)" bash -c "
  cd '$WORK/from-tpl' && ! git log --format=%s | grep -qx 'Add app files'"
expect "generate dari repo non-template -> 400" 400 -X POST "$BASE/api/v1/repos/$USER/from-tpl/generate" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"nope"}'
expect "generate nama duplikat -> 400" 400 -X POST "$BASE/api/v1/repos/$USER/tpl/generate" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"from-tpl"}'
expect "generate oleh stranger (template publik, boleh baca) -> 201" 201 -X POST "$BASE/api/v1/repos/$USER/tpl/generate" \
  -H "Authorization: Bearer $BOB_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bob-copy"}'

# Generate ke org (pemilik org).
expect "create org" 200 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"slug":"org'$SUFFIX'","name":"Org E2E"}'
expect "generate ke org" 201 -X POST "$BASE/api/v1/repos/$USER/tpl/generate" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"org-copy\",\"owner\":\"org$SUFFIX\"}"
step "GET org-copy di bawah org" bash -c "curl -s '$BASE/api/v1/repos/org$SUFFIX/org-copy' -H 'Authorization: Bearer $TOKEN' | grep -q '\"is_template\":false'"

# ---------------- R-8: arsip ----------------
expect "arsip from-tpl (POST /archive)" 200 -X POST "$BASE/api/v1/repos/$USER/from-tpl/archive" \
  -H "Authorization: Bearer $TOKEN"
step "GET from-tpl archived=true" bash -c "curl -s '$BASE/api/v1/repos/$USER/from-tpl' | grep -q '\"archived\":true'"
expect "arsip oleh non-owner -> 403" 403 -X POST "$BASE/api/v1/repos/$USER/from-tpl/archive" \
  -H "Authorization: Bearer $BOB_TOKEN"

# Push ke repo arsip harus ditolak pre-receive hook dengan pesan arsip.
step "push ke repo arsip DITOLAK hook" bash -c "
  cd '$WORK/from-tpl' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && echo 'blocked' > blocked.txt && git add blocked.txt && git commit -qm 'Should be blocked' \
  && git -c http.extraHeader='$AUTH_HEADER' push origin main >'$WORK/push-archived.out' 2>'$WORK/push-archived.err'; [ \$? -ne 0 ] \
  && grep -q 'has been archived' '$WORK/push-archived.err'"
expect "commit web ke repo arsip -> 403" 403 -X POST "$BASE/api/v1/repos/$USER/from-tpl/git/files" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"web.txt","content":"x","message":"web","branch":"main","mode":"create"}'
expect "buat branch di repo arsip -> 403" 403 -X POST "$BASE/api/v1/repos/$USER/from-tpl/git/branches" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"nope-branch"}'
printf 'upload-blocked\n' > "$WORK/up.txt"
expect "upload ke repo arsip -> 403" 403 -X POST "$BASE/api/v1/repos/$USER/from-tpl/git/files/upload" \
  -H "Authorization: Bearer $TOKEN" -F "file=@$WORK/up.txt;filename=up.txt"
step "baca repo arsip tetap jalan (tree + clone)" bash -c "
  curl -s '$BASE/api/v1/repos/$USER/from-tpl/git/tree?ref=main' | grep -q 'README.md' \
  && git clone -q '$BASE/$USER/from-tpl.git' '$WORK/from-tpl-readonly'"

# Unarchive: tulis bisa lagi.
expect "unarsip from-tpl (POST /unarchive)" 200 -X POST "$BASE/api/v1/repos/$USER/from-tpl/unarchive" \
  -H "Authorization: Bearer $TOKEN"
step "GET from-tpl archived=false" bash -c "curl -s '$BASE/api/v1/repos/$USER/from-tpl' | grep -q '\"archived\":false'"
expect "commit web setelah unarsip -> 201" 201 -X POST "$BASE/api/v1/repos/$USER/from-tpl/git/files" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"web.txt","content":"back","message":"web after unarchive","branch":"main","mode":"create"}'
step "push setelah unarsip BERHASIL" bash -c "
  cd '$WORK/from-tpl' && git -c http.extraHeader='$AUTH_HEADER' pull -q --rebase origin main && git -c http.extraHeader='$AUTH_HEADER' push -q origin main"
step "file hasil push terlihat di tree" bash -c "curl -s '$BASE/api/v1/repos/$USER/from-tpl/git/tree?ref=main' | grep -q blocked.txt"

echo
echo "template-archive E2E: $PASS passed, $FAIL failed"
[ -n "$FAILED_STEPS" ] && printf 'Gagal:%s\n' "$FAILED_STEPS"
[ "$FAIL" -eq 0 ]
