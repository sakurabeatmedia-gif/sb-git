#!/bin/bash
# SB Git backend end-to-end test — RONDE 4 (Tim SB Git Lanjutan).
# Menguji tiap perbaikan ronde 4 terhadap backend lokal + DB lokal
# (live tidak punya org, jadi perilaku org TIDAK bisa diuji live):
#   KRITIS-2 anggota org keluar -> akses tim dicabut (API + push ditolak)
#   TINGGI-1  owner terakhir tidak bisa dihapus/diturunkan; leave
#   TINGGI-2  is_admin tidak lagi berkuasa atas repo orang lain
#   TINGGI-3  tabrakan slug user-vs-org ditolak kedua arah
#   TINGGI-4  transfer dua langkah (pending sampai disetujui)
#   SEDANG-1  profil org anon hanya menampilkan anggota publik
#   RENDAH-1  anon GET actions/secrets|variables -> 404 (bukan 401)
#   RENDAH-3  alamat noreply untuk commit web/API + masking GET commits
#   RENDAH-4  search users tidak lagi memilih email dari DB
#   Item 10   viewer_role di detail repo dan detail org
#
# Prereq: npm run build sudah jalan (dist/index.js ada); role Postgres
# `sbgit` dengan CREATEDB sudah ada (lihat README ronde 4 di laporan).
# Isolasi: DB throwaway `sbgit_round4` + REPOS_DIR/RELEASES_DIR mktemp —
# DB seed/produksi tidak pernah disentuh. Port 3101/3444 (bukan 3001/3443,
# yang dipakai pekerja frontend paralel) harus bebas; secret JWT dibuat
# acak tiap run dan tidak pernah ditulis ke file.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
PORT_R4=3101
HTTPS_PORT_R4=3444
BASE="http://127.0.0.1:$PORT_R4"
WORK="$(mktemp -d /tmp/sbgit-round4-e2e-XXXXXX)"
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
  local name="$1" want="$2"; shift 2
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

expect_json() { # expect_json <name> <jq-expr> — terhadap resp.json terakhir
  local name="$1" expr="$2"
  if jq -e "$expr" "$WORK/resp.json" >/dev/null 2>&1; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name"
    echo "FAIL: $name"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}

jget() { jq -r "$2" "$1" 2>/dev/null; }

cleanup() {
  [ -n "${BACKEND_PID:-}" ] && kill "$BACKEND_PID" 2>/dev/null && wait "$BACKEND_PID" 2>/dev/null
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

E2E_DB="sbgit_round4"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-round4-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-round4-e2e-releases-XXXXXX)"
# DATABASE_URL wajib diisi dari environment (tanpa default berkredensial
# di dalam file — samakan dengan test-e2e.sh / test-e2e-collab.sh):
#   DATABASE_URL=postgres://sbgit:<password>@localhost:5432/postgres
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL is required in the environment."; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: could not derive test database URLs."; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: could not create isolated test database \"$E2E_DB\"."
  sed 's/^/  /' "$WORK/createdb.out" | head -10
  exit 1
fi
echo "== isolated test database: $E2E_DB (fresh) | REPOS_DIR: $E2E_REPOS_DIR =="

for _port in $PORT_R4 $HTTPS_PORT_R4; do
  if ss -ltn 2>/dev/null | grep -q ":$_port "; then
    echo "FAIL: port $_port is already in use — stop whatever owns it first. This script never kills other processes."
    exit 1
  fi
done
# Secret JWT acak per run (throwaway; tidak ditulis ke file mana pun).
R4_JWT_SECRET="$(openssl rand -hex 32)"
PORT=$PORT_R4 HTTPS_PORT=$HTTPS_PORT_R4 ADMIN_JWT_SECRET="$R4_JWT_SECRET" \
  DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  PUBLIC_URL="https://git.sbmedia.my.id" RATE_LIMIT_GLOBAL=10000 \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  if ! kill -0 "$BACKEND_PID" 2>/dev/null; then break; fi
  sleep 1
done
# Liveness dulu: /health bisa dijawab backend LAIN bila port bertabrakan —
# pastikan proses yang kita start sendiri yang hidup dan log-nya bersih.
step "backend proses sendiri hidup" bash -c "kill -0 $BACKEND_PID"
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"
grep -q "008_round4" "$WORK/backend.log" && { echo "PASS: migrasi 008_round4 diterapkan"; PASS=$((PASS+1)); } \
  || { echo "FAIL: migrasi 008_round4 tidak terlihat di log"; FAIL=$((FAIL+1)); }

SUFFIX="$(date +%s)"
U1="owner$SUFFIX"; U2="member$SUFFIX"; U3="member3-$SUFFIX"; OUT="outsider$SUFFIX"
TGT="target$SUFFIX"; ADM="admin$SUFFIX"; NR="noreply$SUFFIX"
PW="r4-password-123"
ORG="r4org$SUFFIX"

signup() { # signup <username> -> token di stdout
  local u="$1"
  curl -s -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$u\",\"email\":\"$u@example.com\",\"password\":\"$PW\"}" | jq -r '.token'
}
T1=$(signup "$U1"); T2=$(signup "$U2"); T3=$(signup "$U3")
TOUT=$(signup "$OUT"); TTGT=$(signup "$TGT"); TNR=$(signup "$NR")
TADM=$(signup "$ADM")
for t in T1 T2 T3 TOUT TTGT TNR TADM; do
  [ -n "${!t}" ] && [ "${!t}" != "null" ] || { echo "FAIL: signup token kosong ($t)"; exit 1; }
done
echo "PASS: 7 akun signup"
PASS=$((PASS+1))
# Jadikan ADM site admin langsung di DB (tidak ada lagi jalur API untuk itu).
psql "$E2E_DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "UPDATE users SET is_admin=true WHERE username='$ADM'" \
  || { echo "FAIL: tidak bisa menandai $ADM is_admin"; exit 1; }
echo "PASS: akun $ADM ditandai is_admin di DB lokal"
PASS=$((PASS+1))

mkpat() { # mkpat <token> -> PAT
  curl -s -X POST "$BASE/api/v1/auth/tokens" -H "Authorization: Bearer $1" \
    -H 'Content-Type: application/json' -d '{"name":"e2e","scopes":["repo"]}' | jq -r '.token'
}
PAT2=$(mkpat "$T2")

# ================= KRITIS-2 =================
expect "buat org $ORG" 200 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"slug\":\"$ORG\",\"name\":\"R4 Org\"}"
expect "invite $U2 ke org" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"role\":\"member\"}"
expect "invite $U3 ke org" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U3\",\"role\":\"member\"}"
expect "buat tim devs" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"Developers","slug":"devs"}'
expect "tambah $U2 ke tim devs" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams/devs/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\"}"
expect "buat repo privat org-priv" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"org-priv","visibility":"private"}'
expect "tim devs Write di org-priv" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams/devs/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$ORG/org-priv\",\"permission\":\"Write\"}"
expect "anggota tim bisa baca repo privat org (baseline)" 200 \
  "$BASE/api/v1/repos/$ORG/org-priv" -H "Authorization: Bearer $T2"
expect "repo privat muncul di list anggota tim" 200 "$BASE/api/v1/repos" -H "Authorization: Bearer $T2"
expect_json "list anggota tim berisi $ORG/org-priv" ".repos | map(.full_name) | contains([\"$ORG/org-priv\"])"
# Push via tim Write (baseline): harus sukses sebelum dikeluarkan.
step "push anggota tim ke org-priv (baseline)" bash -c "
  export GIT_TERMINAL_PROMPT=0
  rm -rf '$WORK/pushwork' && git init -q -b main '$WORK/pushwork' && cd '$WORK/pushwork' &&
  git config user.name '$U2' && git config user.email '$U2@example.com' &&
  echo hello > f.txt && git add f.txt && git commit -qm 'baseline push' &&
  git remote add origin 'http://$U2:$PAT2@127.0.0.1:$PORT_R4/$ORG/org-priv.git' &&
  git push -q origin main"
expect "hapus $U2 dari org" 200 -X DELETE "$BASE/api/v1/orgs/$ORG/members/$U2" \
  -H "Authorization: Bearer $T1"
step "team_members mantan anggota terhapus di DB" bash -c "
  [ \"\$(psql '$E2E_DATABASE_URL' -tAc \"SELECT count(*) FROM team_members tm JOIN teams t ON t.id=tm.team_id JOIN users u ON u.id=tm.user_id WHERE t.org_id=(SELECT id FROM orgs WHERE slug='$ORG') AND u.username='$U2'\")\" = '0' ]"
expect "mantan anggota tidak bisa baca repo privat org" 404 \
  "$BASE/api/v1/repos/$ORG/org-priv" -H "Authorization: Bearer $T2"
expect "list repo mantan anggota tanpa org-priv" 200 "$BASE/api/v1/repos" -H "Authorization: Bearer $T2"
expect_json "list mantan anggota tidak berisi org-priv" ".repos | map(.full_name) | index(\"$ORG/org-priv\") == null"
step "push mantan anggota ditolak" bash -c "
  export GIT_TERMINAL_PROMPT=0
  cd '$WORK/pushwork' && echo lagi >> f.txt && git add f.txt && git commit -qm 'sesudah dikeluarkan' &&
  ! git push -q origin main 2>/dev/null"
# Pertahanan lapis kedua (roleFor defensif): selipkan baris team_members
# yatim langsung di DB (trigger dimatikan sesaat) — roleFor tetap null.
TEAM_ID=$(psql "$E2E_DATABASE_URL" -tAc "SELECT id FROM teams WHERE slug='devs' AND org_id=(SELECT id FROM orgs WHERE slug='$ORG')")
U2_ID=$(psql "$E2E_DATABASE_URL" -tAc "SELECT id FROM users WHERE username='$U2'")
psql "$E2E_DATABASE_URL" -v ON_ERROR_STOP=1 -q \
  -c "DROP TRIGGER trg_team_members_org_member ON team_members" \
  -c "INSERT INTO team_members (team_id, user_id, role) VALUES ('$TEAM_ID','$U2_ID','member')"
expect "baris team_members yatim tetap tidak memberi akses (roleFor defensif)" 404 \
  "$BASE/api/v1/repos/$ORG/org-priv" -H "Authorization: Bearer $T2"
psql "$E2E_DATABASE_URL" -v ON_ERROR_STOP=1 -q \
  -c "DELETE FROM team_members WHERE team_id='$TEAM_ID' AND user_id='$U2_ID'" \
  -c "CREATE TRIGGER trg_team_members_org_member BEFORE INSERT OR UPDATE ON team_members FOR EACH ROW EXECUTE FUNCTION check_team_member_is_org_member()"
step "trigger tolak INSERT team_members non-anggota org" bash -c "
  psql '$E2E_DATABASE_URL' -v ON_ERROR_STOP=1 -q -c \"INSERT INTO team_members (team_id, user_id, role) VALUES ('$TEAM_ID','$U2_ID','member')\" 2>&1 | grep -qi 'not a member'"
expect "invite kembali $U2 sebagai anggota" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"role\":\"member\"}"

# ================= TINGGI-1 =================
expect "hapus owner terakhir ditolak" 400 -X DELETE "$BASE/api/v1/orgs/$ORG/members/$U1" \
  -H "Authorization: Bearer $T1"
expect "demote owner terakhir ditolak" 400 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"member\"}"
expect "leave owner terakhir ditolak" 400 -X DELETE "$BASE/api/v1/orgs/$ORG/members/me" \
  -H "Authorization: Bearer $T1"
expect "promosikan $U3 jadi owner" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U3\",\"role\":\"owner\"}"
expect "leave owner bila masih ada owner lain: jalan" 200 -X DELETE "$BASE/api/v1/orgs/$ORG/members/me" \
  -H "Authorization: Bearer $T1"
expect "owner tersisa tidak bisa leave (terakhir)" 400 -X DELETE "$BASE/api/v1/orgs/$ORG/members/me" \
  -H "Authorization: Bearer $T3"
expect "owner tersisa tidak bisa demote diri (terakhir)" 400 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U3\",\"role\":\"member\"}"
expect "invite kembali $U1 sebagai member" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"member\"}"
expect "leave anggota biasa: jalan" 200 -X DELETE "$BASE/api/v1/orgs/$ORG/members/me" \
  -H "Authorization: Bearer $T1"
expect "invite kembali $U1 sebagai member (2x)" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"member\"}"

# ================= TINGGI-2 =================
expect "buat repo privat pribadi (korban admin)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"victim","description":"private","visibility":"private","init_readme":true}'
expect "buat repo publik pribadi" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"publicone","description":"public","visibility":"public","init_readme":true}'
expect "site admin tidak bisa baca repo privat orang" 404 \
  "$BASE/api/v1/repos/$U1/victim" -H "Authorization: Bearer $TADM"
expect "site admin tidak bisa PATCH repo orang" 403 -X PATCH "$BASE/api/v1/repos/$U1/victim" \
  -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' \
  -d '{"description":"admin take over"}'
expect "site admin tidak bisa DELETE repo orang" 403 -X DELETE "$BASE/api/v1/repos/$U1/victim" \
  -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' \
  -d '{"name":"victim"}'
expect "site admin tidak bisa buka settings repo orang" 404 \
  "$BASE/api/v1/repos/$U1/victim/settings/features" -H "Authorization: Bearer $TADM"
# Repo PRIVAT + admin tanpa peran -> 404 (aturan oracle 3a: tanpa hak baca,
# jawabannya sama seperti repo tak ada). Di repo PUBLIK admin mendapat 403
# (keberadaan repo sudah sah diketahui, jadi 403 bukan oracle).
expect "site admin tidak bisa minta transfer repo privat orang" 404 -X POST "$BASE/api/v1/repos/$U1/victim/transfer" \
  -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$TGT\"}"
expect "site admin tidak bisa minta transfer repo publik orang" 403 -X POST "$BASE/api/v1/repos/$U1/publicone/transfer" \
  -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$TGT\"}"
expect "list repo site admin tanpa repo privat orang" 200 "$BASE/api/v1/repos" -H "Authorization: Bearer $TADM"
expect_json "list site admin tidak berisi victim privat" ".repos | map(.full_name) | index(\"$U1/victim\") == null"
expect "scope PAT generik admin ditolak" 400 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"x","scopes":["admin"]}'
expect "scope PAT granular admin:org diterima" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"x","scopes":["admin:org"]}'
expect "scope PAT granular delete_repo diterima" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"x","scopes":["delete_repo"]}'

# ================= TINGGI-3 =================
expect "signup username = slug org ditolak" 400 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ORG\",\"email\":\"clash1@example.com\",\"password\":\"$PW\"}"
expect "buat org slug = username ditolak" 400 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"slug\":\"$U2\",\"name\":\"Clash Org\"}"
# Tabrakan tanpa memperhatikan kapital: signup mengizinkan huruf besar,
# slug org hanya huruf kecil — jadi uji dengan user berhuruf besar.
CASEU="CaseUser$SUFFIX"
TCASE=$(signup "$CASEU")
[ -n "$TCASE" ] && [ "$TCASE" != "null" ] || { echo "FAIL: signup CaseUser kosong"; exit 1; }
echo "PASS: signup user huruf-campur $CASEU"
PASS=$((PASS+1))
expect "buat org slug = username (case beda) ditolak" 400 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"slug\":\"caseuser$SUFFIX\",\"name\":\"Clash Org 2\"}"

# ================= TINGGI-4 =================
expect "buat repo moveme (transfer ke user)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d '{"name":"moveme","description":"t","visibility":"public","init_readme":true}'
expect "minta transfer moveme ke $TGT -> pending" 200 -X POST "$BASE/api/v1/repos/$U3/moveme/transfer" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$TGT\"}"
expect_json "transfer moveme berstatus pending" ".status == \"pending\""
expect "repo belum pindah selama pending" 200 "$BASE/api/v1/repos/$U3/moveme" -H "Authorization: Bearer $T3"
TID_MOVEME=$(jget "$WORK/resp.json" '.transfer.id')
# Ambil ulang id transfer dari daftar (resp terakhir sudah tertimpa GET repo).
curl -s "$BASE/api/v1/repos/$U3/moveme/transfers" -H "Authorization: Bearer $T3" -o "$WORK/resp.json"
TID_MOVEME=$(jget "$WORK/resp.json" '.transfers[0].id')
[ -n "$TID_MOVEME" ] && [ "$TID_MOVEME" != "null" ] || { echo "FAIL: id transfer moveme kosong"; exit 1; }
echo "PASS: id transfer moveme didapat"
PASS=$((PASS+1))
expect "orang lain tidak bisa accept transfer" 403 -X POST "$BASE/api/v1/repos/$U3/moveme/transfers/$TID_MOVEME/accept" \
  -H "Authorization: Bearer $TOUT"
expect "repo masih milik peminta sesudah accept gagal" 200 "$BASE/api/v1/repos/$U3/moveme" -H "Authorization: Bearer $T3"
expect "penerima accept transfer -> repo pindah" 200 -X POST "$BASE/api/v1/repos/$U3/moveme/transfers/$TID_MOVEME/accept" \
  -H "Authorization: Bearer $TTGT"
expect_json "accept mengembalikan owner baru" ".repo.owner == \"$TGT\""
expect "repo kini di bawah penerima" 200 "$BASE/api/v1/repos/$TGT/moveme" -H "Authorization: Bearer $TTGT"
expect "repo lama sudah tidak ada" 404 "$BASE/api/v1/repos/$U3/moveme" -H "Authorization: Bearer $T3"
# Transfer ke org: anggota biasa tidak bisa accept, owner org bisa.
expect "buat repo orgmove (transfer ke org)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d '{"name":"orgmove","description":"t","visibility":"public","init_readme":true}'
expect "minta transfer orgmove ke org" 200 -X POST "$BASE/api/v1/repos/$U3/orgmove/transfer" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$ORG\"}"
curl -s "$BASE/api/v1/repos/$U3/orgmove/transfers" -H "Authorization: Bearer $T3" -o "$WORK/resp.json"
TID_ORG=$(jget "$WORK/resp.json" '.transfers[0].id')
[ -n "$TID_ORG" ] && [ "$TID_ORG" != "null" ] || { echo "FAIL: id transfer orgmove kosong"; exit 1; }
echo "PASS: id transfer orgmove didapat"
PASS=$((PASS+1))
expect "anggota org biasa tidak bisa accept transfer org" 403 -X POST "$BASE/api/v1/repos/$U3/orgmove/transfers/$TID_ORG/accept" \
  -H "Authorization: Bearer $T2"
expect "owner org accept transfer org -> repo pindah" 200 -X POST "$BASE/api/v1/repos/$U3/orgmove/transfers/$TID_ORG/accept" \
  -H "Authorization: Bearer $T3"
expect_json "accept org mengembalikan owner org" ".repo.owner == \"$ORG\""
expect "repo kini di bawah org" 200 "$BASE/api/v1/repos/$ORG/orgmove" -H "Authorization: Bearer $T3"
# Satu pending per repo + decline.
expect "buat repo pendme" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d '{"name":"pendme","description":"t","visibility":"public","init_readme":true}'
expect "minta transfer pendme -> pending" 200 -X POST "$BASE/api/v1/repos/$U3/pendme/transfer" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$TGT\"}"
expect "transfer kedua selagi pending ditolak" 400 -X POST "$BASE/api/v1/repos/$U3/pendme/transfer" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$OUT\"}"
curl -s "$BASE/api/v1/repos/$U3/pendme/transfers" -H "Authorization: Bearer $T3" -o "$WORK/resp.json"
TID_PEND=$(jget "$WORK/resp.json" '.transfers[0].id')
expect "penerima decline transfer" 200 -X POST "$BASE/api/v1/repos/$U3/pendme/transfers/$TID_PEND/decline" \
  -H "Authorization: Bearer $TTGT"
expect "repo tetap milik peminta sesudah decline" 200 "$BASE/api/v1/repos/$U3/pendme" -H "Authorization: Bearer $T3"
expect "transfer baru bisa diminta sesudah decline" 200 -X POST "$BASE/api/v1/repos/$U3/pendme/transfer" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$OUT\"}"
# Daftar transfer pending milik penerima.
expect "penerima melihat transfer pending-nya" 200 "$BASE/api/v1/transfers/pending" -H "Authorization: Bearer $TOUT"
expect_json "pending list berisi pendme" ".transfers | map(.repo_name) | contains([\"pendme\"])"

# ================= SEDANG-1 =================
expect "buat repo publik org-pub" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d '{"name":"org-pub","visibility":"public"}'
expect "profil org anon" 200 "$BASE/api/v1/orgs/$ORG"
expect_json "profil org anon tanpa anggota (semua privat)" ".members | length == 0"
expect "owner org jadikan keanggotaan publik" 200 -X PATCH "$BASE/api/v1/orgs/$ORG/members/me" \
  -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' \
  -d '{"public":true}'
expect "profil org anon sesudah 1 publik" 200 "$BASE/api/v1/orgs/$ORG"
expect_json "profil org anon hanya anggota publik" ".members | length == 1 and .[0].username == \"$U3\""
expect "profil org anggota melihat semua anggota" 200 "$BASE/api/v1/orgs/$ORG" -H "Authorization: Bearer $T2"
expect_json "anggota org melihat daftar lengkap" ".members | length >= 3"

# ================= RENDAH-1 =================
expect "anon GET secrets -> 404 (bukan 401)" 404 "$BASE/api/v1/repos/$U1/publicone/actions/secrets"
expect "anon GET variables -> 404 (bukan 401)" 404 "$BASE/api/v1/repos/$U1/publicone/actions/variables"
expect "orang luar GET secrets repo publik -> 404" 404 "$BASE/api/v1/repos/$U1/publicone/actions/secrets" \
  -H "Authorization: Bearer $TOUT"

# ================= RENDAH-3 =================
expect "buat repo plainrepo (email asli dulu)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TNR" -H 'Content-Type: application/json' \
  -d '{"name":"plainrepo","description":"t","visibility":"public","init_readme":true}'
expect "commit awal pakai email asli" 200 "$BASE/api/v1/repos/$NR/plainrepo/git/commits" \
  -H "Authorization: Bearer $TNR"
expect_json "author_email awal = email asli" ".commits[0].author_email == \"$NR@example.com\""
expect "aktifkan noreply" 200 -X PATCH "$BASE/api/v1/auth/me" \
  -H "Authorization: Bearer $TNR" -H 'Content-Type: application/json' \
  -d '{"use_noreply_email":true}'
expect_json "me mengembalikan alamat noreply" ".user.noreply_email != null and (.user.noreply_email | test(\"users.noreply.git.sbmedia.my.id\"))"
NR_ID=$(jget "$WORK/resp.json" '.user.id')
expect "GET commits menutupi email asli sesudah opt-in" 200 "$BASE/api/v1/repos/$NR/plainrepo/git/commits" \
  -H "Authorization: Bearer $TNR"
expect_json "author_email kini noreply" ".commits[0].author_email == \"$NR_ID+$NR@users.noreply.git.sbmedia.my.id\""
step "respons commits tidak mengandung email asli" bash -c "! grep -q '$NR@example.com' '$WORK/resp.json'"
expect "edit file via web (commit baru)" 201 -X POST "$BASE/api/v1/repos/$NR/plainrepo/git/files" \
  -H "Authorization: Bearer $TNR" -H 'Content-Type: application/json' \
  -d '{"path":"hello.txt","content":"hi\n","message":"web edit","mode":"create"}'
expect "commit web edit pakai noreply" 200 "$BASE/api/v1/repos/$NR/plainrepo/git/commits" \
  -H "Authorization: Bearer $TNR"
expect_json "commit web edit author noreply" ".commits[0].author_email == \"$NR_ID+$NR@users.noreply.git.sbmedia.my.id\""

# ================= RENDAH-4 =================
expect "search users" 200 "$BASE/api/v1/search?type=users&q=$NR" -H "Authorization: Bearer $TNR"
expect_json "hasil search users tanpa email" ".results[0].username == \"$NR\" and (.results[0] | has(\"email\") | not)"
expect "search users by email tidak menemukan apa-apa" 200 "$BASE/api/v1/search?type=users&q=$NR@example.com" \
  -H "Authorization: Bearer $TNR"
expect_json "cari by email kosong" ".results | length == 0"

# ================= Item 10: viewer_role =================
expect "detail repo sebagai owner" 200 "$BASE/api/v1/repos/$NR/plainrepo" -H "Authorization: Bearer $TNR"
expect_json "viewer_role owner (repo personal)" ".repo.viewer_role == \"owner\""
expect "detail repo org sebagai owner org" 200 "$BASE/api/v1/repos/$ORG/org-priv" -H "Authorization: Bearer $T3"
expect_json "viewer_role owner (repo org)" ".repo.viewer_role == \"owner\""
expect "detail repo org sebagai anggota" 200 "$BASE/api/v1/repos/$ORG/org-priv" -H "Authorization: Bearer $T2"
expect_json "viewer_role member" ".repo.viewer_role == \"member\""
expect "buat repo publik org-pub untuk reader" 200 "$BASE/api/v1/repos/$ORG/org-pub" -H "Authorization: Bearer $TOUT"
expect_json "viewer_role reader (publik, tanpa peran)" ".repo.viewer_role == \"reader\""
expect "detail repo publik anon" 200 "$BASE/api/v1/repos/$ORG/org-pub"
expect_json "viewer_role null (anon)" ".repo.viewer_role == null"
expect "tambah $OUT kolaborator Read di plainrepo" 200 -X POST "$BASE/api/v1/repos/$NR/plainrepo/settings/collaborators" \
  -H "Authorization: Bearer $TNR" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$OUT\",\"role\":\"Read\"}"
expect "detail repo sebagai kolaborator" 200 "$BASE/api/v1/repos/$NR/plainrepo" -H "Authorization: Bearer $TOUT"
expect_json "viewer_role collaborator" ".repo.viewer_role == \"collaborator\""
expect "detail org sebagai owner" 200 "$BASE/api/v1/orgs/$ORG" -H "Authorization: Bearer $T3"
expect_json "viewer_role owner (org)" ".viewer_role == \"owner\""
expect "detail org sebagai anggota" 200 "$BASE/api/v1/orgs/$ORG" -H "Authorization: Bearer $T2"
expect_json "viewer_role member (org)" ".viewer_role == \"member\""
expect "detail org anon" 200 "$BASE/api/v1/orgs/$ORG"
expect_json "viewer_role null (org anon)" ".viewer_role == null"

echo ""
echo "ROUND4-E2E: $PASS ok, $FAIL gagal"
if [ -n "$FAILED_STEPS" ]; then echo "Gagal:$FAILED_STEPS"; fi
[ "$FAIL" -eq 0 ]
