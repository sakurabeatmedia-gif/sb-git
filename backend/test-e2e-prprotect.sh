#!/bin/bash
# SB Git — E2E P-9 (PR lintas fork) + B-4 (require_conversation_resolution
# + restrict_pushers). Tim SB Git Parity — PR & Branch Protection.
#
# Backend lokal + DB throwaway + repo throwaway (pola test-e2e-collab.sh):
# tidak pernah menyentuh DB/repo seed/produksi. Butuh DATABASE_URL env
# (user Postgres dengan CREATEDB) dan dist/index.js hasil `npm run build`.
# Port 3001/3443 harus bebas. Keluar non-zero bila ada langkah gagal.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3011"
# Port 3001/3443 dipakai backend tim paralel lain di VM ini — E2E ini
# memakai 3011/3453 (PORT/HTTPS_PORT) supaya tidak mengganggu mereka.
WORK="$(mktemp -d /tmp/sbgit-prprotect-e2e-XXXXXX)"
PASS=0; FAIL=0; FAILED_STEPS=""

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
  if [ "$code" = "$want" ]; then PASS=$((PASS+1)); echo "PASS: $name (HTTP $code)"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name (wanted HTTP $want, got $code)"
    echo "FAIL: $name (wanted HTTP $want, got $code)"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}
expect_json() { # expect_json <name> <jq-expr>
  local name="$1"; local expr="$2"
  if jq -e "$expr" "$WORK/resp.json" >/dev/null 2>&1; then PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name"
    echo "FAIL: $name"; echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}
jget() { jq -r "$2" "$1" 2>/dev/null; }

cleanup() {
  [ -n "${BACKEND_PID:-}" ] && kill "$BACKEND_PID" 2>/dev/null && wait "$BACKEND_PID" 2>/dev/null
  # Simpan log backend bila ada kegagalan (WORK dihapus di bawah).
  if [ "$FAIL" -ne 0 ] && [ -f "$WORK/backend.log" ]; then
    cp "$WORK/backend.log" /tmp/sbgit-prprotect-e2e-backend.log 2>/dev/null || true
  fi
  if [ -n "${E2E_MAINT_URL:-}" ] && [ -n "${E2E_DB:-}" ]; then
    psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" 2>/dev/null || true
  fi
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }

E2E_DB="sbgit_prprotect_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-prprotect-e2e-repos-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(grep -h '^DATABASE_URL=' .env 2>/dev/null | cut -d= -f2-)"
fi
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL is not set and backend/.env has no DATABASE_URL"; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: could not parse DATABASE_URL"; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: could not create isolated test database \"$E2E_DB\""; sed 's/^/  /' "$WORK/createdb.out" | head -10; exit 1
fi
echo "== isolated test database: $E2E_DB | REPOS_DIR: $E2E_REPOS_DIR =="

for _port in 3011 3453; do
  if ss -ltn 2>/dev/null | grep -q ":$_port "; then
    echo "FAIL: port $_port is already in use — stop whatever owns it first."; exit 1
  fi
done

if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi
export ADMIN_JWT_SECRET
RUNNER_TOKEN="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$WORK/releases" \
  PORT=3011 HTTPS_PORT=3453 PUBLIC_URL="http://127.0.0.1:3011" \
  RATE_LIMIT_GLOBAL=10000 RUNNER_TOKEN="$RUNNER_TOKEN" \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do curl -s "$BASE/health" | grep -q '"ok":true' && break; sleep 1; done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"

SUFFIX="$(date +%s)"
U1="own-$SUFFIX"; U2="fork-$SUFFIX"; U3="out-$SUFFIX"
PW="prprotect-password-123"

expect "signup owner" 200 -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' -d "{\"username\":\"$U1\",\"email\":\"$U1@example.com\",\"password\":\"$PW\"}"
T1=$(jget "$WORK/resp.json" '.token')
expect "signup forker" 200 -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' -d "{\"username\":\"$U2\",\"email\":\"$U2@example.com\",\"password\":\"$PW\"}"
T2=$(jget "$WORK/resp.json" '.token')
expect "signup outsider" 200 -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' -d "{\"username\":\"$U3\",\"email\":\"$U3@example.com\",\"password\":\"$PW\"}"
T3=$(jget "$WORK/resp.json" '.token')
[ -n "$T1" ] && [ -n "$T2" ] && [ -n "$T3" ] || { echo "FAIL: no tokens"; exit 1; }

mkpat() { # mkpat <jwt> -> prints PAT
  curl -s -X POST "$BASE/api/v1/auth/tokens" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d '{"name":"e2e","scopes":["repo"]}' | jq -r '.token'
}
PAT1=$(mkpat "$T1"); PAT2=$(mkpat "$T2"); PAT3=$(mkpat "$T3")
AUTH1="Authorization: Basic $(printf 'x:%s' "$PAT1" | base64)"
AUTH2="Authorization: Basic $(printf 'x:%s' "$PAT2" | base64)"
AUTH3="Authorization: Basic $(printf 'x:%s' "$PAT3" | base64)"

expect "create repo demo (owner)" 201 -X POST "$BASE/api/v1/repos" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"name":"demo","description":"PR protect E2E","visibility":"public","init_readme":true}'

# --- isi main: satu file awal via push HTTP owner ---
step "clone upstream + push base file" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/wc' && cd '$WORK/wc' && git config user.name '$U1' && git config user.email '$U1@example.com' \
  && printf 'hello\n' > hello.txt && git add hello.txt && git commit -qm 'base file' \
  && git -c http.extraHeader='$AUTH1' push -q origin main"

# --- P-9: fork, commit di fork, PR lintas fork ---
expect "fork demo as user2" 201 -X POST "$BASE/api/v1/repos/$U1/demo/fork" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{}'
expect_json "fork recorded as fork" '.repo.is_fork == true'
expect "list forks shows user2 fork" 200 "$BASE/api/v1/repos/$U1/demo/forks" -H "Authorization: Bearer $T1"
expect_json "forks list has 1 fork" '.forks | length == 1'

step "clone fork + push feat-x branch" bash -c "
  git clone -q '$BASE/$U2/demo.git' '$WORK/fork' && cd '$WORK/fork' && git config user.name '$U2' && git config user.email '$U2@example.com' \
  && git checkout -qb feat-x && printf 'from fork\n' > fork.txt && git add fork.txt && git commit -qm 'fork change' \
  && git -c http.extraHeader='$AUTH2' push -q origin feat-x"

expect "PR lintas fork via head_repo" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d "{\"base\":\"main\",\"head\":\"feat-x\",\"head_repo\":\"$U2/demo\",\"title\":\"Fork PR\",\"body\":\"from fork\"}"
expect_json "PR #1 head_repo tercatat" '.pull.head_repo == "'"$U2/demo"'"'
expect_json "PR #1 head label user:branch" '.pull.head == "'"$U2:feat-x"'"'
expect "GET PR #1 detail" 200 "$BASE/api/v1/repos/$U1/demo/pulls/1" -H "Authorization: Bearer $T1"
expect_json "PR #1 diff memuat fork.txt" '.diff.files | map(.path) | contains(["fork.txt"])'
expect_json "PR #1 mergeable" '.pull.mergeable == true'

expect "merge PR #1 lintas fork" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/1/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"merge"}'
step "main upstream memuat fork.txt sesudah merge" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/verify1' && test -f '$WORK/verify1/fork.txt' && grep -q 'from fork' '$WORK/verify1/fork.txt'"

# --- P-9: bentuk head "user:branch" + penolakan repo bukan fork ---
step "fork branch feat-y" bash -c "
  cd '$WORK/fork' && git checkout -qb feat-y origin/main 2>/dev/null || git checkout -qb feat-y; printf 'second\n' > fork2.txt && git add fork2.txt && git commit -qm 'second fork change' \
  && git -c http.extraHeader='$AUTH2' push -q origin feat-y"
expect "PR lintas fork via head user:branch" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d "{\"base\":\"main\",\"head\":\"$U2:feat-y\",\"title\":\"Fork PR 2\",\"body\":\"second\"}"
expect_json "PR #2 head_repo tercatat" '.pull.head_repo == "'"$U2/demo"'"'
expect "PR #2 resolve-conflicts ditolak (head di fork)" 400 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/2/resolve" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"files":{"fork2.txt":"x"}}'
expect "merge PR #2 lintas fork (rebase)" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/2/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"rebase"}'
step "main upstream memuat fork2.txt sesudah rebase" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/verify2' && test -f '$WORK/verify2/fork2.txt'"

expect "create unrelated repo (bukan fork)" 201 -X POST "$BASE/api/v1/repos" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{"name":"other","visibility":"public","init_readme":true}'
step "push branch ke repo unrelated" bash -c "
  git clone -q '$BASE/$U2/other.git' '$WORK/other' && cd '$WORK/other' && git config user.name '$U2' && git config user.email '$U2@example.com' \
  && git checkout -qb side && printf 'x\n' > x.txt && git add x.txt && git commit -qm 'side' \
  && git -c http.extraHeader='$AUTH2' push -q origin side"
expect "PR dari repo bukan fork ditolak" 400 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d "{\"base\":\"main\",\"head\":\"side\",\"head_repo\":\"$U2/other\",\"title\":\"Not a fork\",\"body\":\"no\"}"
expect "PR head branch tak ada di fork ditolak" 400 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d "{\"base\":\"main\",\"head\":\"nope\",\"head_repo\":\"$U2/demo\",\"title\":\"No branch\",\"body\":\"no\"}"
expect "PR head owner != head_repo ditolak" 400 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d "{\"base\":\"main\",\"head\":\"$U3:feat-x\",\"head_repo\":\"$U2/demo\",\"title\":\"Mismatch\",\"body\":\"no\"}"

# --- B-4: require_conversation_resolution ---
step "push branch feat-z se-repo" bash -c "
  cd '$WORK/wc' && git fetch -q origin && git checkout -qb feat-z origin/main && printf 'z\n' > z.txt && git add z.txt && git commit -qm 'z change' \
  && git -c http.extraHeader='$AUTH1' push -q origin feat-z"
expect "PR #3 se-repo" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"base":"main","head":"feat-z","title":"PR 3","body":"z"}'
expect "set protection: require_conversation_resolution ON" 200 -X POST "$BASE/api/v1/repos/$U1/demo/settings/branches/main/protection" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"require_reviews":false,"require_status_checks":false,"require_conversation_resolution":true,"block_force_push":true,"block_deletion":true,"restrict_pushers":[]}'
expect "comment PR #3 (user2)" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/3/comments" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{"body":"please fix this line","path":"z.txt","line":1}'
CID=$(jget "$WORK/resp.json" '.comment.id')
[ -n "$CID" ] && [ "$CID" != "null" ] || { echo "FAIL: no comment id"; exit 1; }
expect "merge PR #3 tertahan (percakapan belum resolved)" 409 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/3/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"merge"}'
expect_json "alasan blocker menyebut unresolved" '.error | test("unresolved conversation")'
expect "GET PR #3 memuat merge_blockers" 200 "$BASE/api/v1/repos/$U1/demo/pulls/3" -H "Authorization: Bearer $T1"
expect_json "merge_blockers berisi unresolved" '.merge_blockers | map(test("unresolved conversation")) | any'
expect "resolve oleh outsider ditolak (403)" 403 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/3/comments/$CID/resolve" -H "Authorization: Bearer $T3" -H 'Content-Type: application/json' -d '{"resolved":true}'
expect "resolve komentar oleh penulis PR" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/3/comments/$CID/resolve" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"resolved":true}'
expect_json "komentar kini resolved" '.comment.resolved == true'
expect "merge PR #3 lolos sesudah resolve" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/3/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"merge"}'

# unresolve -> tertahan lagi -> resolve -> lolos (PR #4)
step "push branch feat-w se-repo" bash -c "
  cd '$WORK/wc' && git fetch -q origin && git checkout -qb feat-w origin/main && printf 'w\n' > w.txt && git add w.txt && git commit -qm 'w change' \
  && git -c http.extraHeader='$AUTH1' push -q origin feat-w"
expect "PR #4 se-repo" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"base":"main","head":"feat-w","title":"PR 4","body":"w"}'
expect "comment PR #4" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/comments" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{"body":"nitpick"}'
CID4=$(jget "$WORK/resp.json" '.comment.id')
expect "resolve komentar PR #4" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/comments/$CID4/resolve" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{"resolved":true}'
expect "unresolve komentar PR #4" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/comments/$CID4/resolve" -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{"resolved":false}'
expect "merge PR #4 tertahan sesudah unresolve" 409 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"merge"}'
expect "resolve lagi PR #4" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/comments/$CID4/resolve" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"resolved":true}'
expect "merge PR #4 lolos" 200 -X POST "$BASE/api/v1/repos/$U1/demo/pulls/4/merge" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{"method":"merge"}'

# --- B-4: restrict_pushers (push langsung via HTTP git) ---
expect "tambah user2 sebagai Write collaborator" 200 -X POST "$BASE/api/v1/repos/$U1/demo/settings/collaborators" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d "{\"username\":\"$U2\",\"role\":\"Write\"}"
expect "tambah user3 sebagai Write collaborator" 200 -X POST "$BASE/api/v1/repos/$U1/demo/settings/collaborators" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d "{\"username\":\"$U3\",\"role\":\"Write\"}"
expect "set protection: restrict_pushers=[user2]" 200 -X POST "$BASE/api/v1/repos/$U1/demo/settings/branches/main/protection" -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d "{\"require_reviews\":false,\"require_status_checks\":false,\"require_conversation_resolution\":true,\"block_force_push\":true,\"block_deletion\":true,\"restrict_pushers\":[\"$U2\"]}"

step "push langsung user2 ke main (ada di daftar) lolos" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/push2' && cd '$WORK/push2' && git config user.name '$U2' && git config user.email '$U2@example.com' \
  && printf 'by u2\n' >> hello.txt && git commit -qam 'u2 direct push' \
  && git -c http.extraHeader='$AUTH2' push -q origin main"
step "push langsung user3 ke main (di luar daftar) ditolak hook" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/push3' && cd '$WORK/push3' && git config user.name '$U3' && git config user.email '$U3@example.com' \
  && printf 'by u3\n' >> hello.txt && git commit -qam 'u3 direct push' \
  && git -c http.extraHeader='$AUTH3' push origin main 2>&1 | grep -q \"not allowed to push directly\""
step "push langsung owner ke main (exempt) lolos" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/push1' && cd '$WORK/push1' && git config user.name '$U1' && git config user.email '$U1@example.com' \
  && printf 'by owner\n' >> hello.txt && git commit -qam 'owner direct push' \
  && git -c http.extraHeader='$AUTH1' push -q origin main"

expect "hapus protection (flag OFF)" 200 -X DELETE "$BASE/api/v1/repos/$U1/demo/settings/branches/main/protection" -H "Authorization: Bearer $T1"
step "push langsung user3 ke main sesudah flag OFF lolos" bash -c "
  git clone -q '$BASE/$U1/demo.git' '$WORK/push3b' && cd '$WORK/push3b' && git config user.name '$U3' && git config user.email '$U3@example.com' \
  && printf 'by u3 after off\n' >> hello.txt && git commit -qam 'u3 push after protection off' \
  && git -c http.extraHeader='$AUTH3' push -q origin main"

echo
echo "== $PASS passed, $FAIL failed =="
if [ "$FAIL" -ne 0 ]; then echo "Failed steps:$FAILED_STEPS"; echo "Backend log: $WORK/backend.log (dihapus trap cleanup — lihat output di atas)"; exit 1; fi
echo "ALL GREEN"
