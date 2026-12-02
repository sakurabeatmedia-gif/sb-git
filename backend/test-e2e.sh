#!/bin/bash
# SB Git backend end-to-end test (BACKEND-CORE scope).
# Starts the backend on HTTP 3001 (+ HTTPS 3443 when a local cert exists),
# then exercises signup/login/PAT, repos, real git clone/push over HTTP and
# HTTPS, branches, web file edits, archive, import, star/fork/pin, Pages,
# secret-scanning, SSH + GPG keys and 2FA, using curl and the real git CLI.
# No mock data.
# Isolation: the backend runs against a fresh throwaway database
# (`sbgit_e2e`) and throwaway REPOS_DIR/RELEASES_DIR under /tmp — the
# seed/production database and data/repos are never touched. If port 3001
# or 3443 is already in use, the script FAILS instead of killing the
# process that owns the port. Every step prints PASS/FAIL; the script
# exits non-zero if any step fails.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
BASES="https://127.0.0.1:3443"
WORK="$(mktemp -d /tmp/sbgit-e2e-XXXXXX)"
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

# expect <name> <expected-http-code> <curl-args...>: runs curl, checks code.
expect() {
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

jget() { # jget <file> <jq-expr>
  jq -r "$2" "$1" 2>/dev/null
}

cleanup() {
  if [ -n "${BACKEND_PID:-}" ]; then kill "$BACKEND_PID" 2>/dev/null; wait "$BACKEND_PID" 2>/dev/null; fi
  # Drop the throwaway test database and its repos (best effort — the
  # seed/production database is never touched here).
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

# Local HTTPS cert for the 3443 tests (self-signed, local only).
# (via bash: script disimpan 644 di git seperti semua .sh lain.)
if [ ! -f "$ROOT/data/tls/cert.pem" ]; then
  bash "$ROOT/scripts/gen-local-cert.sh" || { echo "FAIL: could not generate local TLS cert"; exit 1; }
fi

# --- E2E isolation: never touch the seed/production database or repos ---
# The backend reads DATABASE_URL + REPOS_DIR from the environment first
# (backend/.env is only a fallback), so this script points both at
# throwaway locations: a fresh `sbgit_e2e` database created with the same
# credentials the backend uses, and fresh mktemp dirs for repos and
# release assets. If the test database cannot be created, FAIL loudly —
# never fall back to the seed/production database.
E2E_DB="sbgit_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-e2e-releases-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$BACKEND/.env" | tr -d '\r' | sed 's/^"//; s/"$//')"
fi
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL is not set and backend/.env has no DATABASE_URL — cannot create an isolated test database"; exit 1; }
# Rewrite the database name in the URL with python3 so passwords with
# special characters survive intact.
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: could not parse DATABASE_URL to build the test database URL"; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: could not create isolated test database \"$E2E_DB\" — refusing to run against the seed/production database."
  sed 's/^/  /' "$WORK/createdb.out" | head -10
  echo "Hint: the database user in DATABASE_URL needs CREATEDB (as the postgres superuser: ALTER USER <user> CREATEDB;)."
  exit 1
fi
echo "== isolated test database: $E2E_DB (fresh) | REPOS_DIR: $E2E_REPOS_DIR | RELEASES_DIR: $E2E_RELEASES_DIR =="

echo "== starting backend (PORT 3001, RATE_LIMIT_GLOBAL=10000) =="
# Port 3001 is the SB Git backend port by contract. If something already
# owns it (or the HTTPS port 3443), FAIL with a clear message — this
# script never kills processes it did not start.
for _port in 3001 3443; do
  if ss -ltn 2>/dev/null | grep -q ":$_port "; then
    echo "FAIL: port $_port is already in use — stop the dev backend (or whatever owns port $_port) first, then re-run. This script never kills other processes."
    exit 1
  fi
done
# Throwaway JWT secret (same defect as test-e2e-actions.sh): env.ts
# ALLOW_INSECURE_DEFAULTS only fills its own config, never
# process.env — collab-shared.ts requireSecret() reads process.env
# directly at module load and throws without a real >=32-char secret,
# so a fresh clone + clean env crashes the backend at startup.
# Generate a random per-run throwaway secret when none is supplied
# (never written to a file); a caller-supplied ADMIN_JWT_SECRET is
# respected as-is.
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" RATE_LIMIT_GLOBAL=10000 node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"
step "backend HTTPS /health OK (self-signed)" bash -c "curl -sk '$BASES/health' | grep -q '\"ok\":true'"

# Fixture data that used to come from the seed database: the isolated
# test database has no sbmedia user/repo, so create a minimal one via
# the API. The fork + follow steps below need it.
expect "fixture signup sbmedia" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d '{"username":"sbmedia","email":"sbmedia-e2e@example.com","password":"sbmedia-password-123"}'
FIXTURE_TOKEN=$(jget "$WORK/resp.json" '.token')
[ -n "$FIXTURE_TOKEN" ] && [ "$FIXTURE_TOKEN" != "null" ] || { echo "FAIL: no token from fixture signup"; exit 1; }
expect "fixture create sbmedia/forgebase" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"forgebase","description":"E2E fixture repo","visibility":"public","init_readme":true}'

SUFFIX="$(date +%s)"
USER="e2e$SUFFIX"
EMAIL="e2e$SUFFIX@example.com"
PW="e2e-password-123"

expect "signup" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER\",\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
TOKEN=$(jget "$WORK/resp.json" '.token')
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "FAIL: no token from signup"; exit 1; }

expect "login" 200 -X POST "$BASE/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
LOGIN_TOKEN=$(jget "$WORK/resp.json" '.token')
[ -n "$LOGIN_TOKEN" ] && [ "$LOGIN_TOKEN" != "null" ] || { echo "FAIL: no token from login"; exit 1; }

expect "auth/me" 200 "$BASE/api/v1/auth/me" -H "Authorization: Bearer $TOKEN"

expect "create PAT" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"e2e","scopes":["repo"]}'
PAT=$(jget "$WORK/resp.json" '.token')
case "$PAT" in sbgit_pat_*) ;; *) echo "FAIL: PAT has wrong format: $PAT"; exit 1;; esac
echo "PASS: PAT format sbgit_pat_<32 hex>"
PASS=$((PASS+1))
expect "list PATs (token value never returned)" 200 "$BASE/api/v1/auth/tokens" -H "Authorization: Bearer $TOKEN"
grep -q 'sbgit_pat_' "$WORK/resp.json" && { echo "FAIL: token value leaked in list"; FAIL=$((FAIL+1)); } || { echo "PASS: PAT list does not leak token value"; PASS=$((PASS+1)); }

expect "create repo hello (init README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"hello","description":"E2E test repo","visibility":"public","init_readme":true}'
expect "create repo second" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"second","description":"Second E2E repo","visibility":"public"}'
expect "list repos finds hello" 200 "$BASE/api/v1/repos?q=hello&owner=$USER"
grep -q '"hello"' "$WORK/resp.json" || { echo "FAIL: hello not in list"; FAIL=$((FAIL+1)); }
expect "get repo hello" 200 "$BASE/api/v1/repos/$USER/hello"
expect "repo tree shows README" 200 "$BASE/api/v1/repos/$USER/hello/git/tree?ref=main"
grep -q 'README.md' "$WORK/resp.json" || { echo "FAIL: README.md not in tree"; FAIL=$((FAIL+1)); }

# --- real git over HTTP ---
AUTH_HEADER="Authorization: Basic $(printf 'x:%s' "$PAT" | base64)"
step "clone via HTTP (public, no auth)" git clone -q "$BASE/$USER/hello.git" "$WORK/hello-http"
step "push commit via HTTP with PAT" bash -c "
  cd '$WORK/hello-http' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && echo 'hello sbgit' > hello.txt && git add hello.txt && git commit -qm 'Add hello.txt' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q origin main"
step "pushed file visible via API tree" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/git/tree?ref=main' | grep -q hello.txt"
step "commit list shows the push" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/git/commits?ref=main' | grep -q 'Add hello.txt'"
step "raw file serves pushed content" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/raw/main/hello.txt' | grep -q 'hello sbgit'"
step "blame works" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/git/blame?ref=main&path=hello.txt' | grep -q '$USER'"

# --- real git over HTTPS 3443 (self-signed; GIT_SSL_NO_VERIFY=1 is local-test-only) ---
step "clone via HTTPS 3443 (self-signed)" bash -c "GIT_SSL_NO_VERIFY=1 git clone -q '$BASES/$USER/hello.git' '$WORK/hello-https'"
step "push via HTTPS with PAT" bash -c "
  cd '$WORK/hello-https' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && echo 'via https' >> hello.txt && git commit -qam 'Update via HTTPS' \
  && GIT_SSL_NO_VERIFY=1 git -c http.extraHeader='$AUTH_HEADER' push -q origin main"

# --- branches, web file edit, compare ---
expect "create branch feature-x" 201 -X POST "$BASE/api/v1/repos/$USER/hello/git/branches" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"feature-x","from":"main"}'
expect "list branches" 200 "$BASE/api/v1/repos/$USER/hello/git/branches"
expect "web file create docs/index.html" 201 -X POST "$BASE/api/v1/repos/$USER/hello/git/files" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"docs/index.html","content":"<h1>SB Git Pages</h1>","message":"Add Pages index","branch":"main","mode":"create"}'

# --- web file upload (multipart, many files, one commit) ---
printf 'upload one\n' > "$WORK/up1.txt"
printf 'upload two\n' > "$WORK/up2.txt"
python3 -c "open('$WORK/up.bin','wb').write(bytes(range(256)))"
expect "upload 2 text + 1 binary file" 201 -X POST "$BASE/api/v1/repos/$USER/hello/git/files/upload" \
  -H "Authorization: Bearer $TOKEN" \
  -F "files=@$WORK/up1.txt" -F "files=@$WORK/up2.txt" -F "files=@$WORK/up.bin;type=application/octet-stream" \
  -F "dir=uploads" -F "message=Upload test files"
UP_COMMIT=$(jget "$WORK/resp.json" '.commit')
[ -n "$UP_COMMIT" ] && [ "$UP_COMMIT" != "null" ] || { echo "FAIL: no commit from upload"; FAIL=$((FAIL+1)); }
grep -q 'uploads/up1.txt' "$WORK/resp.json" || { echo "FAIL: upload response missing files"; FAIL=$((FAIL+1)); }
step "uploaded files visible via API tree" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/git/tree?ref=main&path=uploads' | grep -q up1.txt"
step "uploaded text file content intact" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/raw/main/uploads/up1.txt' | grep -q 'upload one'"
curl -s "$BASE/api/v1/repos/$USER/hello/raw/main/uploads/up.bin" -o "$WORK/up-back.bin"
step "uploaded binary file byte-exact" cmp "$WORK/up.bin" "$WORK/up-back.bin"
step "upload commit message in commit list" bash -c "curl -s '$BASE/api/v1/repos/$USER/hello/git/commits?ref=main' | grep -q 'Upload test files'"
expect "upload by non-writer is 403" 403 -X POST "$BASE/api/v1/repos/$USER/hello/git/files/upload" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -F "files=@$WORK/up1.txt"
expect "upload with dir traversal is 400" 400 -X POST "$BASE/api/v1/repos/$USER/hello/git/files/upload" \
  -H "Authorization: Bearer $TOKEN" -F "files=@$WORK/up1.txt" -F "dir=../evil"
expect "upload with no files is 400" 400 -X POST "$BASE/api/v1/repos/$USER/hello/git/files/upload" \
  -H "Authorization: Bearer $TOKEN" -F "message=empty"

# --- free repo names + empty repos (README optional) ---
expect "create digits-only repo 123 (no README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"123","visibility":"public","init_readme":false}'
step "empty repo tree is empty, not an error" bash -c "curl -s '$BASE/api/v1/repos/$USER/123/git/tree?ref=main' | grep -q '\"entries\":\[\]'"
expect "create repo with spaces Drama China (no README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Drama China","visibility":"public","init_readme":false}'
step "spaced repo clone_url is encoded" bash -c "curl -s '$BASE/api/v1/repos/$USER/Drama%20China' | grep -q 'Drama%20China.git'"
expect "create repo ProyekKU-2026 with README" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"ProyekKU-2026","visibility":"public","init_readme":true}'
step "README repo tree shows README.md" bash -c "curl -s '$BASE/api/v1/repos/$USER/ProyekKU-2026/git/tree?ref=main' | grep -q README.md"
expect "repo name with slash is 400" 400 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"a/b","visibility":"public"}'
expect "repo name with .. is 400" 400 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"a..b","visibility":"public"}'
step "first push to empty repo 123 works" bash -c "
  rm -rf '$WORK/empty-push' && mkdir '$WORK/empty-push' && cd '$WORK/empty-push' \
  && git init -q -b main && git config user.name '$USER' && git config user.email '$EMAIL' \
  && echo 'first' > first.txt && git add . && git commit -qm 'First commit' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q '$BASE/$USER/123.git' main"
step "pushed file visible in repo 123" bash -c "curl -s '$BASE/api/v1/repos/$USER/123/git/tree?ref=main' | grep -q first.txt"
expect "compare main...feature-x" 200 "$BASE/api/v1/repos/$USER/hello/git/compare/main...feature-x"
ARCH_CODE=$(curl -s -o "$WORK/hello.zip" -w "%{http_code}" "$BASE/api/v1/repos/$USER/hello/archive/main.zip")
if [ "$ARCH_CODE" = "200" ]; then
  PASS=$((PASS+1)); echo "PASS: archive ZIP (HTTP 200)"
else
  FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - archive ZIP (wanted HTTP 200, got $ARCH_CODE)"
  echo "FAIL: archive ZIP (wanted HTTP 200, got $ARCH_CODE)"
fi
step "archive ZIP is a real zip" bash -c "unzip -l '$WORK/hello.zip' | grep -q hello.txt"
expect "Pages serves docs/index.html" 200 "$BASE/pages/$USER/hello/"
grep -q 'SB Git Pages' "$WORK/resp.json" || { echo "FAIL: Pages body mismatch"; FAIL=$((FAIL+1)); }

# --- Pages repo org (Opsi 1): slug kanonis <org>-<repo>, slug-pembuat 404 ---
# Buat org + repo org publik + repo org privat, publish gh-pages ke repo
# org lewat git HTTP (pembuat org = owner_id repo org, jadi PAT-nya bisa
# push), lalu curl subdomain org-slug (200) dan creator-slug (404).
ORG="e2eorg$SUFFIX"
expect "create org $ORG" 200 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"slug\":\"$ORG\",\"name\":\"E2E Org Pages\"}"
expect "create org repo site (public)" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"site","visibility":"public"}'
expect "create org repo rahasia (private)" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"rahasia","visibility":"private"}'
step "publish gh-pages to org repo via HTTP" bash -c "
  rm -rf '$WORK/org-pages' && git clone -q '$BASE/$ORG/site.git' '$WORK/org-pages' \
  && cd '$WORK/org-pages' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && git checkout -q --orphan gh-pages && (git rm -q -rf . 2>/dev/null || true) \
  && echo '<h1>ORG PAGES $ORG/site</h1>' > index.html && git add index.html \
  && git commit -qm 'Publish Pages' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q origin gh-pages"
expect "Pages org-slug <org>-<repo> serves gh-pages" 200 -H "Host: $ORG-site.pages.sbmedia.my.id" "$BASE/"
grep -q "ORG PAGES $ORG/site" "$WORK/resp.json" || { echo "FAIL: org Pages body mismatch"; FAIL=$((FAIL+1)); }
expect "Pages creator-slug repo org -> 404" 404 -H "Host: $USER-site.pages.sbmedia.my.id" "$BASE/"
grep -q 'Site not found' "$WORK/resp.json" || { echo "FAIL: creator-slug body is not Site not found"; FAIL=$((FAIL+1)); }
expect "Pages org privat -> 404" 404 -H "Host: $ORG-rahasia.pages.sbmedia.my.id" "$BASE/"
grep -q 'Site not found' "$WORK/resp.json" || { echo "FAIL: private org body is not Site not found"; FAIL=$((FAIL+1)); }

# --- secret scanning: a push containing a fake AWS key must be rejected ---
step "secret push is blocked by pre-receive hook" bash -c "
  cd '$WORK/hello-http' && git pull -q origin main \
  && echo 'AKIAIOSFODNN7EXAMPLE' > secret.txt && git add secret.txt && git commit -qm 'Add secret (must be blocked)' \
  && git -c http.extraHeader='$AUTH_HEADER' push origin main >'$WORK/push-secret.out' 2>&1; rc=\$?; grep -qi secret '$WORK/push-secret.out' && test \$rc -ne 0"
# The working copy now has a rejected commit; drop it so later steps are clean.
step "drop rejected secret commit" bash -c "cd '$WORK/hello-http' && git reset -q --hard origin/main"

# --- SSH key + 2FA + OAuth 501 ---
ssh-keygen -t ed25519 -N '' -f "$WORK/e2e_key" -C "e2e@$USER" -q
PUBKEY=$(cat "$WORK/e2e_key.pub")
expect "add SSH key" 201 -X POST "$BASE/api/v1/settings/ssh-keys" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"e2e\",\"key\":\"$PUBKEY\"}"
grep -q 'SHA256:' "$WORK/resp.json" || { echo "FAIL: SSH fingerprint missing"; FAIL=$((FAIL+1)); }

# --- GPG keys: real keys, real fingerprints ---
# If the gpg binary is absent, SKIP this block with a clear message —
# never a fake PASS and never a FAIL for a missing tool.
if ! command -v gpg >/dev/null 2>&1; then
  echo "SKIP: GPG key tests (gpg binary not found on this machine)"
else
  export GNUPGHOME="$WORK/gnupg"
  mkdir -p "$GNUPGHOME" && chmod 700 "$GNUPGHOME"
  step "generate test PGP key 1" gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "E2E One <$EMAIL>" ed25519 sign never
  gpg --batch --armor --export "$EMAIL" > "$WORK/gpg1.asc"
  GPG1_FPR=$(gpg --batch --show-keys --with-colons "$WORK/gpg1.asc" | awk -F: '/^fpr:/ {print $10; exit}')
  [ -n "$GPG1_FPR" ] || { echo "FAIL: could not read fingerprint of generated key 1"; exit 1; }
  jq -n --arg key "$(cat "$WORK/gpg1.asc")" '{key: $key}' > "$WORK/gpg1.json"
  expect "add GPG key 1" 201 -X POST "$BASE/api/v1/settings/gpg-keys" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d @"$WORK/gpg1.json"
  GPG1_ID=$(jget "$WORK/resp.json" '.key.id')
  step "GPG key 1 fingerprint matches local gpg" bash -c "jq -e '.key.fingerprint == \"$GPG1_FPR\"' '$WORK/resp.json' >/dev/null"
  step "generate test PGP key 2" gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "E2E Two <e2e2-$SUFFIX@example.com>" ed25519 sign never
  gpg --batch --armor --export "e2e2-$SUFFIX@example.com" > "$WORK/gpg2.asc"
  GPG2_FPR=$(gpg --batch --show-keys --with-colons "$WORK/gpg2.asc" | awk -F: '/^fpr:/ {print $10; exit}')
  [ -n "$GPG2_FPR" ] || { echo "FAIL: could not read fingerprint of generated key 2"; exit 1; }
  jq -n --arg key "$(cat "$WORK/gpg2.asc")" '{key: $key}' > "$WORK/gpg2.json"
  expect "add GPG key 2" 201 -X POST "$BASE/api/v1/settings/gpg-keys" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d @"$WORK/gpg2.json"
  GPG2_ID=$(jget "$WORK/resp.json" '.key.id')
  expect "list GPG keys shows 2" 200 "$BASE/api/v1/settings/gpg-keys" -H "Authorization: Bearer $TOKEN"
  step "GPG list has both fingerprints" bash -c "jq -e '.keys | length == 2' '$WORK/resp.json' >/dev/null && grep -q '$GPG1_FPR' '$WORK/resp.json' && grep -q '$GPG2_FPR' '$WORK/resp.json'"
  expect "delete GPG key 1" 200 -X DELETE "$BASE/api/v1/settings/gpg-keys/$GPG1_ID" -H "Authorization: Bearer $TOKEN"
  expect "list GPG keys shows 1 left" 200 "$BASE/api/v1/settings/gpg-keys" -H "Authorization: Bearer $TOKEN"
  step "deleted GPG key 1 is gone from list" bash -c "jq -e '.keys | length == 1' '$WORK/resp.json' >/dev/null && ! grep -q '$GPG1_FPR' '$WORK/resp.json'"
  expect "delete missing GPG key returns 404" 404 -X DELETE "$BASE/api/v1/settings/gpg-keys/00000000-0000-0000-0000-000000000000" -H "Authorization: Bearer $TOKEN"
  expect "add invalid GPG key rejected" 400 -X POST "$BASE/api/v1/settings/gpg-keys" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"key":"this is not a PGP key"}'
fi

expect "Google OAuth returns honest 501" 501 "$BASE/api/v1/auth/google/url"
expect "GitHub OAuth returns honest 501" 501 "$BASE/api/v1/auth/github/url"

expect "2FA enroll" 200 -X POST "$BASE/api/v1/auth/2fa/enroll" -H "Authorization: Bearer $TOKEN"
TOTP_SECRET=$(jget "$WORK/resp.json" '.secret')
TOTP_CODE=$(python3 - "$TOTP_SECRET" <<'PY'
import sys, hmac, hashlib, base64, struct, time
secret = sys.argv[1]
key = base64.b32decode(secret)
counter = struct.pack(">Q", int(time.time()) // 30)
digest = hmac.new(key, counter, hashlib.sha1).digest()
off = digest[-1] & 0x0F
code = (struct.unpack(">I", digest[off:off+4])[0] & 0x7FFFFFFF) % 1000000
print(f"{code:06d}")
PY
)
expect "2FA verify enables TOTP" 200 -X POST "$BASE/api/v1/auth/2fa/verify" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"code\":\"$TOTP_CODE\"}"
# Login with 2FA on must now demand an MFA challenge.
expect "login with 2FA returns mfa_required" 200 -X POST "$BASE/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
grep -q 'mfa_required' "$WORK/resp.json" || { echo "FAIL: mfa_required missing"; FAIL=$((FAIL+1)); }
MFA_TOKEN=$(jget "$WORK/resp.json" '.mfa_token')
TOTP_CODE2=$(python3 - "$TOTP_SECRET" <<'PY'
import sys, hmac, hashlib, base64, struct, time
secret = sys.argv[1]
key = base64.b32decode(secret)
counter = struct.pack(">Q", int(time.time()) // 30)
digest = hmac.new(key, counter, hashlib.sha1).digest()
off = digest[-1] & 0x0F
code = (struct.unpack(">I", digest[off:off+4])[0] & 0x7FFFFFFF) % 1000000
print(f"{code:06d}")
PY
)
expect "MFA challenge exchanges code for token" 200 -X POST "$BASE/api/v1/auth/mfa/challenge" \
  -H 'Content-Type: application/json' \
  -d "{\"mfa_token\":\"$MFA_TOKEN\",\"code\":\"$TOTP_CODE2\"}"

# --- import, star, fork ---
expect "import small public repo" 201 -X POST "$BASE/api/v1/repos/import" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://github.com/octocat/Hello-World.git","name":"hello-world-import"}'
expect "imported repo tree" 200 "$BASE/api/v1/repos/$USER/hello-world-import/git/tree"
expect "star repo" 200 -X POST "$BASE/api/v1/repos/$USER/hello/star" -H "Authorization: Bearer $TOKEN"
# Fork someone else's repo (forking your own repo is rejected, like GitHub).
expect "fork sbmedia/forgebase" 201 -X POST "$BASE/api/v1/repos/sbmedia/forgebase/fork" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{}'
expect "fork shows in forgebase forks list" 200 "$BASE/api/v1/repos/sbmedia/forgebase/forks"
step "fork clones via HTTP" git clone -q "$BASE/$USER/forgebase.git" "$WORK/hello-fork-check"

# --- pinned repositories (max 6, pin order, owner only) ---
expect "pin hello" 200 -X POST "$BASE/api/v1/repos/$USER/hello/pin" -H "Authorization: Bearer $TOKEN"
step "pin hello returns position 1" bash -c "jq -e '.position == 1' '$WORK/resp.json' >/dev/null"
expect "pin second" 200 -X POST "$BASE/api/v1/repos/$USER/second/pin" -H "Authorization: Bearer $TOKEN"
step "pin second returns position 2" bash -c "jq -e '.position == 2' '$WORK/resp.json' >/dev/null"
expect "pin hello again is idempotent" 200 -X POST "$BASE/api/v1/repos/$USER/hello/pin" -H "Authorization: Bearer $TOKEN"
step "re-pin keeps position 1" bash -c "jq -e '.position == 1' '$WORK/resp.json' >/dev/null"
expect "pinned list" 200 "$BASE/api/v1/users/$USER/pinned"
step "pinned list order hello then second" bash -c "jq -e '.pinned | length == 2 and .[0].name == \"hello\" and .[1].name == \"second\" and .[0].position == 1 and .[1].position == 2' '$WORK/resp.json' >/dev/null"
expect "profile pinned_repos matches" 200 "$BASE/api/v1/users/$USER"
step "profile pinned_repos has hello + second" bash -c "jq -e '.pinned_repos | length == 2 and .[0].name == \"hello\"' '$WORK/resp.json' >/dev/null"
expect "pin someone else's repo is forbidden" 403 -X POST "$BASE/api/v1/repos/sbmedia/forgebase/pin" -H "Authorization: Bearer $TOKEN"
# Fill up to the 6-pin limit, then the 7th pin must be rejected.
for i in 3 4 5 6; do
  expect "create repo pin$i" 201 -X POST "$BASE/api/v1/repos" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"name\":\"pin$i\",\"description\":\"Pin limit test repo $i\",\"visibility\":\"public\"}"
  expect "pin pin$i" 200 -X POST "$BASE/api/v1/repos/$USER/pin$i/pin" -H "Authorization: Bearer $TOKEN"
done
expect "create repo pin7" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"pin7","description":"Pin limit test repo 7","visibility":"public"}'
expect "7th pin is rejected (max 6)" 400 -X POST "$BASE/api/v1/repos/$USER/pin7/pin" -H "Authorization: Bearer $TOKEN"
expect "unpin second" 200 -X DELETE "$BASE/api/v1/repos/$USER/second/pin" -H "Authorization: Bearer $TOKEN"
expect "pinned list after unpin" 200 "$BASE/api/v1/users/$USER/pinned"
step "pinned list has 5 left, second gone" bash -c "jq -e '.pinned | length == 5' '$WORK/resp.json' >/dev/null && ! grep -q '\"second\"' '$WORK/resp.json'"
expect "unpin again is idempotent" 200 -X DELETE "$BASE/api/v1/repos/$USER/second/pin" -H "Authorization: Bearer $TOKEN"
expect "pinned list of unknown user is 404" 404 "$BASE/api/v1/users/no-such-user-xyz/pinned"

# --- users / explore / emails / orgs (dashboard follow-up) ---
expect "user profile" 200 "$BASE/api/v1/users/$USER"
grep -q '"total_commits"' "$WORK/resp.json" || { echo "FAIL: profile missing contributions"; FAIL=$((FAIL+1)); }
expect "follow sbmedia" 200 -X POST "$BASE/api/v1/users/sbmedia/follow" -H "Authorization: Bearer $TOKEN"
expect "sbmedia followers list" 200 "$BASE/api/v1/users/sbmedia/followers"
expect "explore trending" 200 "$BASE/api/v1/explore/trending"
expect "explore topics" 200 "$BASE/api/v1/explore/topics"
expect "account emails" 200 "$BASE/api/v1/settings/emails" -H "Authorization: Bearer $TOKEN"
expect "orgs list" 200 "$BASE/api/v1/orgs"

# --- sessions + rename/visibility sanity ---
expect "list sessions" 200 "$BASE/api/v1/auth/sessions" -H "Authorization: Bearer $TOKEN"
expect "make second repo private" 200 -X PATCH "$BASE/api/v1/repos/$USER/second" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"visibility":"private"}'
step "private repo clone without auth fails" bash -c "! git clone -q '$BASE/$USER/second.git' '$WORK/second-private' 2>/dev/null"
step "private repo clone with PAT works" bash -c "git -c http.extraHeader='$AUTH_HEADER' clone -q '$BASE/$USER/second.git' '$WORK/second-private-auth'"

# --- matriks oracle repo privat 3x3 (Tim SB Git Lanjutan, 3a) ---
# {anon, login non-kolaborator (sbmedia), pemilik} x {repo tak ada, repo
# privat (second), repo publik (hello)}. Semua sel "tak berhak baca"
# harus 404 (dulu 401 anon / 403 login); semua sel "berhak" tetap 200.
# FIXTURE_TOKEN = sbmedia, pemilik forgebase publik, bukan kolaborator
# repo privat second milik USER.
expect "matriks anon GET repo tak ada is 404" 404 "$BASE/api/v1/repos/$USER/no-such-repo-xyz"
expect "matriks anon GET repo privat is 404 (dulu 401)" 404 "$BASE/api/v1/repos/$USER/second"
expect "matriks anon GET repo publik is 200" 200 "$BASE/api/v1/repos/$USER/hello"
expect "matriks luar GET repo tak ada is 404" 404 "$BASE/api/v1/repos/$USER/no-such-repo-xyz" -H "Authorization: Bearer $FIXTURE_TOKEN"
expect "matriks luar GET repo privat is 404 (dulu 403)" 404 "$BASE/api/v1/repos/$USER/second" -H "Authorization: Bearer $FIXTURE_TOKEN"
expect "matriks luar GET repo publik is 200" 200 "$BASE/api/v1/repos/$USER/hello" -H "Authorization: Bearer $FIXTURE_TOKEN"
expect "matriks owner GET repo privat is 200" 200 "$BASE/api/v1/repos/$USER/second" -H "Authorization: Bearer $TOKEN"
expect "matriks anon git/tree privat is 404" 404 "$BASE/api/v1/repos/$USER/second/git/tree?ref=main"
expect "matriks luar git/tree privat is 404" 404 "$BASE/api/v1/repos/$USER/second/git/tree?ref=main" -H "Authorization: Bearer $FIXTURE_TOKEN"
expect "matriks owner git/tree privat is 200" 200 "$BASE/api/v1/repos/$USER/second/git/tree?ref=main" -H "Authorization: Bearer $TOKEN"
# Ronde 4 (temuan tambahan saat pengujian push): transport git WAJIB
# menantang permintaan tanpa kredensial dengan 401 + WWW-Authenticate —
# klien git hanya mengirim kredensial SETELAH 401, jadi 404-everywhere
# membuat clone/push repo privat dengan kredensial URL mustahil (GitHub
# juga 401 di sini; oracle API di atas TIDAK berubah). Tantangan diberikan
# untuk repo tak ada maupun privat, jadi tidak membocorkan keberadaan.
step "matriks anon info-refs privat is 401 + WWW-Authenticate" bash -c "test \"\$(curl -s -o /dev/null -w '%{http_code}' '$BASE/$USER/second.git/info/refs?service=git-upload-pack')\" = 401"
step "matriks luar info-refs privat is 404" bash -c "test \"\$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer $FIXTURE_TOKEN' '$BASE/$USER/second.git/info/refs?service=git-upload-pack')\" = 404"
step "matriks anon info-refs privat DENGAN WWW-Authenticate" bash -c "curl -s -D - -o /dev/null '$BASE/$USER/second.git/info/refs?service=git-upload-pack' | grep -qi 'www-authenticate'"
step "matriks anon HEAD privat is 404" bash -c "test \"\$(curl -s -o /dev/null -w '%{http_code}' '$BASE/$USER/second.git/HEAD')\" = 404"
# Tanpa kredensial, ls-remote repo privat tetap gagal (kini 401 menantang
# auth, bukan 404 "not found" — lihat catatan di atas).
step "matriks anon ls-remote privat gagal (401)" bash -c "GIT_TERMINAL_PROMPT=0 git ls-remote '$BASE/$USER/second.git' >'$WORK/lsr.out' 2>'$WORK/lsr.err'; test \$? -ne 0"
expect "matriks luar PATCH settings/general privat is 404 (dulu 403)" 404 -X PATCH "$BASE/api/v1/repos/$USER/second/settings/general" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -H 'Content-Type: application/json' -d '{}'
expect "matriks luar PATCH settings/general publik is 403 (tetap)" 403 -X PATCH "$BASE/api/v1/repos/$USER/hello/settings/general" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -H 'Content-Type: application/json' -d '{}'
expect "matriks luar POST settings/domains privat is 404 (dulu 403)" 404 -X POST "$BASE/api/v1/repos/$USER/second/settings/domains" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -H 'Content-Type: application/json' -d '{"hostname":"not a host!!"}'
expect "matriks luar POST settings/domains publik is 403 (tetap)" 403 -X POST "$BASE/api/v1/repos/$USER/hello/settings/domains" \
  -H "Authorization: Bearer $FIXTURE_TOKEN" -H 'Content-Type: application/json' -d '{"hostname":"not a host!!"}'

echo
echo "== E2E RESULT: $PASS passed, $FAIL failed =="
if [ "$FAIL" -ne 0 ]; then
  echo "Failed steps:$FAILED_STEPS"
  echo "Backend log tail:"
  tail -30 "$WORK/backend.log" | sed 's/^/  /'
  exit 1
fi
echo "E2E DONE — all checks passed"
