#!/bin/bash
# SB Git Parity — E2E J-3/J-4 (Tim SB Git Parity, Tim Projects).
# Menguji Projects level user + automation lewat backend HTTP sungguhan
# di :3001 (bukan inject): signup, repo + label + issue, proyek user
# (CRUD + visibilitas publik), aturan label_to_status /
# issue_closed_to_done / auto_add, dan tombol Run rules now.
#
# Isolasi: database throwaway `sbgit_parity_projects_e2e` + REPOS_DIR /
# RELEASES_DIR mktemp — database/repo produksi tidak disentuh. Port 3001
# harus bebas; skrip FAIL bila sudah dipakai (tidak membunuh proses lain).
# Setiap langkah mencetak PASS/FAIL; keluar non-zero bila ada yang gagal.
# Butuh: DATABASE_URL (atau backend/.env), psql, jq, node, dist ter-build.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
WORK="$(mktemp -d /tmp/sbgit-parity-projects-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>: jalankan, hitung PASS/FAIL.
  local name="$1"; shift
  if "$@" >"$WORK/last.out" 2>"$WORK/last.err"; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS\n  - $name"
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
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS\n  - $name (mau HTTP $want, dapat $code)"
    echo "FAIL: $name (mau HTTP $want, dapat $code)"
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
E2E_DB="sbgit_parity_projects_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-parity-projects-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-parity-projects-e2e-releases-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(grep -E '^DATABASE_URL=' .env 2>/dev/null | cut -d= -f2-)"
fi
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL tidak diset dan backend/.env tidak punya DATABASE_URL"; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: tidak bisa membuat database throwaway $E2E_DB"; sed 's/^/  /' "$WORK/createdb.out" | head; exit 1
fi

if ss -ltn 2>/dev/null | grep -q ":3001 "; then
  echo "FAIL: port 3001 sudah dipakai — hentikan backend lain dulu"; exit 1
fi
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  RATE_LIMIT_GLOBAL=10000 node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
  [ "$i" = 30 ] && { echo "FAIL: backend tidak sehat dalam 30 dtk"; tail -20 "$WORK/backend.log"; exit 1; }
done
echo "PASS: backend sehat di :3001 (DB throwaway $E2E_DB)"
PASS=$((PASS+1))

UA="pt-e2e-a"
UB="pt-e2e-b"
CT=(-H "Content-Type: application/json")
signup() { # signup <user> <out-var-token>
  local u="$1"
  curl -s -X POST "$BASE/api/v1/auth/signup" "${CT[@]}" \
    -d "{\"username\":\"$u\",\"email\":\"$u@example.local\",\"password\":\"pt-e2e-pass-123\"}" | jq -r '.token // empty'
}
TOKEN_A="$(signup "$UA")"
TOKEN_B="$(signup "$UB")"
step "signup A + B (token didapat)" bash -c "[ -n '$TOKEN_A' ] && [ -n '$TOKEN_B' ]"
AUTH_A=(-H "Authorization: Bearer $TOKEN_A")
AUTH_B=(-H "Authorization: Bearer $TOKEN_B")

# --- setup: repo publik A + label + 2 issue ---
expect "buat repo publik A" 201 -X POST "$BASE/api/v1/repos" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"name":"pt-repo","visibility":"public","description":"repo tes E2E projects"}'
expect "buat label wip" 200 -X POST "$BASE/api/v1/repos/$UA/pt-repo/labels" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"name":"wip","color":"fbca04"}'
expect "buat issue #1 (label wip)" 200 -X POST "$BASE/api/v1/repos/$UA/pt-repo/issues" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"title":"Issue berlabel wip","labels":["wip"]}'
expect "buat issue #2" 200 -X POST "$BASE/api/v1/repos/$UA/pt-repo/issues" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"title":"Issue polos"}'

# ============================ J-3 ============================
expect "buat proyek user A" 200 -X POST "$BASE/api/v1/user/projects" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"title":"Proyek E2E","description":"board pribadi"}'
PROJ="$(curl -s "$BASE/api/v1/user/projects" "${AUTH_A[@]}" | jq -r '.projects[0].id // empty')"
step "id proyek user didapat" bash -c "[ -n '$PROJ' ]"
expect "anon tidak bisa buat proyek user" 401 -X POST "$BASE/api/v1/user/projects" "${CT[@]}" \
  -d '{"title":"Anon"}'
expect "daftar proyek user publik (anon)" 200 "$BASE/api/v1/users/$UA/projects"
step "daftar publik anon berisi proyek" bash -c "curl -s '$BASE/api/v1/users/$UA/projects' | jq -e '.projects | map(.id) | index(\"$PROJ\") >= 0' >/dev/null"
step "detail publik anon: field Status default ada" bash -c "curl -s '$BASE/api/v1/users/$UA/projects/$PROJ' | jq -e '.fields | map(.name) | index(\"Status\") >= 0' >/dev/null"
expect "orang lain tidak bisa tambah item" 404 -X POST "$BASE/api/v1/user/projects/$PROJ/items" "${AUTH_B[@]}" "${CT[@]}" \
  -d '{"type":"draft","title":"Nyusup"}'
expect "tambah issue #1 ke proyek user" 200 -X POST "$BASE/api/v1/user/projects/$PROJ/items" "${AUTH_A[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"number\":1,\"repo\":\"$UA/pt-repo\"}"
expect "tambah draft ke proyek user" 200 -X POST "$BASE/api/v1/user/projects/$PROJ/items" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"type":"draft","title":"Ide liar"}'
expect "custom field di proyek user" 200 -X POST "$BASE/api/v1/user/projects/$PROJ/fields" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"name":"Priority","type":"single_select","options":["P0","P1"]}'

# ============================ J-4 ============================
expect "aturan label_to_status dibuat" 200 -X POST "$BASE/api/v1/projects/$PROJ/rules" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"type":"label_to_status","config":{"label":"wip","status":"In Progress"}}'
expect "aturan issue_closed_to_done dibuat" 200 -X POST "$BASE/api/v1/projects/$PROJ/rules" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"type":"issue_closed_to_done","config":{}}'
expect "tipe aturan tidak dikenal ditolak" 400 -X POST "$BASE/api/v1/projects/$PROJ/rules" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"type":"teleport","config":{}}'
expect "orang lain tidak bisa buat aturan" 403 -X POST "$BASE/api/v1/projects/$PROJ/rules" "${AUTH_B[@]}" "${CT[@]}" \
  -d '{"type":"issue_closed_to_done","config":{}}'
# (c) label_to_status saat item ditambah: #1 berlabel wip -> In Progress.
step "label_to_status saat tambah item (#1 -> In Progress)" bash -c "curl -s '$BASE/api/v1/users/$UA/projects/$PROJ/items' | jq -e '.items[] | select(.issue_number==1) | .status==\"In Progress\"' >/dev/null"
# Tutup #2, tambahkan ke proyek, lalu Run rules now -> Done.
expect "tutup issue #2" 200 -X PATCH "$BASE/api/v1/repos/$UA/pt-repo/issues/2" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"state":"closed"}'
expect "tambah issue #2 (closed) ke proyek" 200 -X POST "$BASE/api/v1/user/projects/$PROJ/items" "${AUTH_A[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"number\":2,\"repo\":\"$UA/pt-repo\"}"
expect "Run rules now" 200 -X POST "$BASE/api/v1/projects/$PROJ/rules/run" "${AUTH_A[@]}"
step "issue_closed_to_done via Run (#2 -> Done)" bash -c "curl -s '$BASE/api/v1/users/$UA/projects/$PROJ/items' | jq -e '.items[] | select(.issue_number==2) | .status==\"Done\"' >/dev/null"
# (a) auto_add saat board dimuat — aturan dibuat SETELAH alur di atas,
# supaya auto_add tidak menarik #2 duluan sebelum ditambahkan manual.
expect "aturan auto_add dibuat" 200 -X POST "$BASE/api/v1/projects/$PROJ/rules" "${AUTH_A[@]}" "${CT[@]}" \
  -d "{\"type\":\"auto_add\",\"config\":{\"repo\":\"$UA/pt-repo\"}}"
# (a) auto_add saat board dimuat: issue #3 dibuat sesudah aturan.
expect "buat issue #3 sesudah aturan auto_add" 200 -X POST "$BASE/api/v1/repos/$UA/pt-repo/issues" "${AUTH_A[@]}" "${CT[@]}" \
  -d '{"title":"Issue baru untuk auto-add"}'
step "board dimuat (200)" bash -c "curl -s -o /dev/null -w '%{http_code}' '$BASE/api/v1/users/$UA/projects/$PROJ' | grep -q 200"
step "auto_add saat board dimuat (#3 masuk proyek)" bash -c "curl -s '$BASE/api/v1/users/$UA/projects/$PROJ/items' | jq -e '.items[] | select(.issue_number==3)' >/dev/null"

# Bersih-bersih: hapus proyek user.
expect "hapus proyek user milik sendiri" 200 -X DELETE "$BASE/api/v1/user/projects/$PROJ" "${AUTH_A[@]}"
expect "proyek yang dihapus tidak ditemukan lagi" 404 "$BASE/api/v1/users/$UA/projects/$PROJ"

echo
echo "E2E J-3/J-4: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "Langkah gagal:$FAILED_STEPS"
  echo "--- backend.log (20 baris terakhir):"; tail -20 "$WORK/backend.log"
  exit 1
fi
exit 0
