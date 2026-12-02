#!/bin/bash
# SB Git — E2E ronde 6, P2-B: Code scanning + Dependabot (Tim SB Git Lanjutan).
# Starts the backend on HTTP 3101 (3001 belongs to the parallel P2-A worker) against a fresh throwaway database
# (`sbgit_p2b_e2e`) and throwaway REPOS_DIR/RELEASES_DIR, then:
#   1. pushes a fixture repo with dangerous code + vulnerable deps ->
#      the post-receive hook must create code-scanning + Dependabot
#      alerts automatically (no manual scan call);
#   2. dismisses/reopens a code alert;
#   3. creates a Dependabot fix PR for lodash, merges it, rescans ->
#      the lodash alerts become fixed;
#   4. pushes a fix for the eval() finding -> that alert becomes fixed;
#   5. creates a secret-shaped file via the WEB file API (pre-receive
#      would block it over git push) -> a secret code-scanning alert
#      appears (alerts, not blocks);
#   6. verifies a custom rule from .sbgit/code-scanning.json fired.
# Isolation: the seed/production database and data/repos are never
# touched. If port 3101 is already in use, the script FAILS instead of
# killing the process that owns the port. Every step prints PASS/FAIL;
# the script exits non-zero if any step fails.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3101"
WORK="$(mktemp -d /tmp/sbgit-p2b-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>: runs command, prints PASS/FAIL.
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
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS\n  - $name (wanted HTTP $want, got $code)"
    echo "FAIL: $name (wanted HTTP $want, got $code)"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}

jget() { # jget <file> <jq-expr>
  jq -r "$2" "$1" 2>/dev/null
}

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

E2E_DB="sbgit_p2b_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-p2b-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-p2b-e2e-releases-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL=$(grep -E '^DATABASE_URL=' "$BACKEND/.env" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
fi
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL tidak ada (env/.env)"; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: tidak bisa mem-parse DATABASE_URL"; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: tidak bisa membuat database throwaway $E2E_DB"; sed 's/^/  /' "$WORK/createdb.out" | head -10; exit 1
fi
echo "== isolated test database: $E2E_DB (fresh) | REPOS_DIR: $E2E_REPOS_DIR =="

echo "== starting backend (PORT 3101, RATE_LIMIT_GLOBAL=10000) =="
if ss -ltn 2>/dev/null | grep -q ":3101 "; then
  echo "FAIL: port 3101 is already in use — stop the process that owns it first. This script never kills other processes."
  exit 1
fi
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET=$(python3 -c "import secrets; print(secrets.token_hex(24))")
fi
export ADMIN_JWT_SECRET
PORT=3101 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" RATE_LIMIT_GLOBAL=10000 node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"

# --- fixture: 1 pengguna + repo throwaway ---
SUFFIX="$(date +%s)"
USER="p2b$SUFFIX"
EMAIL="p2b$SUFFIX@example.com"
PW="p2b-password-123"
expect "signup" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER\",\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
TOKEN=$(jget "$WORK/resp.json" '.token')
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "FAIL: no token from signup"; exit 1; }
expect "create PAT" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"p2b-e2e","scopes":["repo"]}'
PAT=$(jget "$WORK/resp.json" '.token')
case "$PAT" in sbgit_pat_*) ;; *) echo "FAIL: PAT has wrong format"; exit 1;; esac
AUTH_HEADER="Authorization: Basic $(printf 'x:%s' "$PAT" | base64)"
expect "create repo scan-demo" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"scan-demo","description":"P2-B E2E fixture","visibility":"public","init_readme":true}'

CS="$BASE/api/v1/repos/$USER/scan-demo/security/code-scanning"
DEP="$BASE/api/v1/repos/$USER/scan-demo/security/dependabot"
OV="$BASE/api/v1/repos/$USER/scan-demo/security/overview"
AUTH_HDR="Authorization: Bearer $TOKEN"
export AUTH_HDR
acurl() { curl -s -H "$AUTH_HDR" "$@"; }
export -f acurl

# --- fixture repo: dangerous code + vulnerable deps + custom rule ---
step "clone scan-demo via HTTP" git clone -q "$BASE/$USER/scan-demo.git" "$WORK/scan-demo"
cat > "$WORK/scan-demo/package.json" <<'EOF'
{
  "name": "scan-demo",
  "version": "1.0.0",
  "dependencies": {
    "lodash": "^4.17.19",
    "express": "4.19.1",
    "react": "18.2.0"
  }
}
EOF
cat > "$WORK/scan-demo/requirements.txt" <<'EOF'
django==3.2.12
flask==2.2.3
EOF
mkdir -p "$WORK/scan-demo/src" "$WORK/scan-demo/.sbgit"
cat > "$WORK/scan-demo/src/app.js" <<'EOF'
const out = eval(userInput);
db.query("SELECT * FROM users WHERE id = " + userId);
document.getElementById("x").innerHTML = userName;
EOF
cat > "$WORK/scan-demo/src/safe.js" <<'EOF'
const out = 1 + 1;
db.query("SELECT * FROM users WHERE id = $1", [userId]);
EOF
cat > "$WORK/scan-demo/src/todo.js" <<'EOF'
// FIXME: reset the password here before release
const a = 1;
EOF
cat > "$WORK/scan-demo/app.py" <<'EOF'
import pickle
data = pickle.loads(untrusted)
import yaml
cfg = yaml.load(open("x.yml"))
EOF
cat > "$WORK/scan-demo/.sbgit/code-scanning.json" <<'EOF'
{
  "patterns": [
    { "id": "todo-password", "name": "TODO about password",
      "pattern": "FIXME.*password", "severity": "low",
      "message": "A FIXME mentions a password — resolve it before shipping.",
      "extensions": [".js"] }
  ]
}
EOF
step "push fixture (dangerous code + vuln deps)" bash -c "
  cd '$WORK/scan-demo' && git config user.name '$USER' && git config user.email '$EMAIL' \
  && git add -A && git commit -qm 'Add fixture: vulnerable deps + dangerous code' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q origin main"

# The post-receive hook scans synchronously during the push, so alerts
# must already exist — no manual scan call here on purpose.
step "code alerts exist after push (auto-scan)" bash -c "
  acurl '$CS/alerts?state=open'  | jq -e '.alerts | length >= 5' >/dev/null"
step "js-eval alert found" bash -c "
  acurl '$CS/alerts?state=open'  | grep -q 'js-eval'"
step "js-sql-concat alert found" bash -c "
  acurl '$CS/alerts?state=open'  | grep -q 'js-sql-concat'"
step "py-pickle-loads alert found" bash -c "
  acurl '$CS/alerts?state=open'  | grep -q 'py-pickle-loads'"
step "custom rule alert found" bash -c "
  acurl '$CS/alerts?state=open'  | grep -q 'custom-todo-password'"
step "safe.js produces no alert" bash -c "
  ! acurl '$CS/alerts?state=open'  | grep -q 'safe.js'"
step "code alert has file+line detail" bash -c "
  acurl '$CS/alerts?state=open&rule=js-eval'  | jq -e '.alerts[0] | .file_path == \"src/app.js\" and .line_start == 1 and (.snippet | contains(\"eval\"))' >/dev/null"
step "rules endpoint lists built-ins" bash -c "
  curl -s '$CS/rules'  | jq -e '.rules | length >= 18' >/dev/null"

step "dependabot alerts exist after push (auto-scan)" bash -c "
  acurl '$DEP/alerts?state=open'  | jq -e '.alerts | length >= 4' >/dev/null"
step "lodash has 2 advisories" bash -c "
  acurl '$DEP/alerts?state=open'  | jq -e '[.alerts[] | select(.package_name==\"lodash\")] | length == 2' >/dev/null"
step "express alert with fixed 4.19.2" bash -c "
  acurl '$DEP/alerts?state=open'  | jq -e '[.alerts[] | select(.package_name==\"express\" and .fixed_version==\"4.19.2\")] | length == 1' >/dev/null"
step "django alert found" bash -c "
  acurl '$DEP/alerts?state=open'  | grep -q 'django'"
step "flask (fixed) has no alert" bash -c "
  ! acurl '$DEP/alerts?state=open'  | grep -q 'flask'"
step "react has no alert" bash -c "
  ! acurl '$DEP/alerts?state=open'  | grep -q '\"react\"'"
step "advisory DB metadata honest" bash -c "
  acurl '$DEP/database'  | jq -e '.entries >= 20 and (.updated | test(\"^[0-9]{4}-[0-9]{2}-[0-9]{2}$\"))' >/dev/null"
step "overview reports scanning enabled + open counts" bash -c "
  acurl '$OV'  | jq -e '.code_scanning.enabled == true and .dependabot.enabled == true and .code_scanning.open_alerts >= 5 and .dependabot.open_alerts >= 4' >/dev/null"

# --- dismiss / reopen a code alert ---
EVAL_N=$(acurl "$CS/alerts?state=open&rule=js-eval" -H "$AUTH_HDR" | jq -r '.alerts[0].number')
[ -n "$EVAL_N" ] && [ "$EVAL_N" != "null" ] || { echo "FAIL: no js-eval alert number"; exit 1; }
expect "dismiss js-eval alert" 200 -X PATCH "$CS/alerts/$EVAL_N" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' \
  -d '{"state":"dismissed","dismissed_reason":"false-positive"}'
step "dismissed alert listed under dismissed" bash -c "
  acurl '$CS/alerts?state=dismissed'  | jq -e '[.alerts[] | select(.number==$EVAL_N)] | length == 1' >/dev/null"
expect "reopen js-eval alert" 200 -X PATCH "$CS/alerts/$EVAL_N" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' \
  -d '{"state":"open"}'
step "reopened alert back under open" bash -c "
  acurl '$CS/alerts?state=open&rule=js-eval'  | jq -e '[.alerts[] | select(.number==$EVAL_N)] | length == 1' >/dev/null"

# --- Dependabot fix PR for lodash (GHSA-29r9-5g4x-4r8x) ---
LODASH_N=$(acurl "$DEP/alerts?state=open" -H "$AUTH_HDR" | jq -r '[.alerts[] | select(.package_name=="lodash" and .advisory_id=="GHSA-29r9-5g4x-4r8x")][0].number')
[ -n "$LODASH_N" ] && [ "$LODASH_N" != "null" ] || { echo "FAIL: no lodash GHSA-29r9 alert number"; exit 1; }
expect "create lodash fix PR" 200 -X POST "$DEP/alerts/$LODASH_N/fix" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' -d '{}'
FIX_PR=$(jget "$WORK/resp.json" '.fix.prNumber')
[ -n "$FIX_PR" ] && [ "$FIX_PR" != "null" ] || { echo "FAIL: no fix PR number"; exit 1; }
step "fix PR exists via API" bash -c "
  acurl '$BASE/api/v1/repos/$USER/scan-demo/pulls/$FIX_PR'  | grep -q 'Bump lodash'"
step "fix branch bumps lodash to 4.17.21" bash -c "
  cd '$WORK/scan-demo' && git fetch -q origin 'dependabot/npm/lodash-4.17.21' \
  && git show FETCH_HEAD:package.json | grep -q '4.17.21'"
step "second fix call returns same PR (no duplicate)" bash -c "
  curl -s -X POST '$DEP/alerts/$LODASH_N/fix' -H \"$AUTH_HDR\" -H 'Content-Type: application/json' -d '{}' | jq -e '.fix.prNumber == $FIX_PR and .fix.alreadyExisted == true' >/dev/null"
expect "merge lodash fix PR" 200 -X POST "$BASE/api/v1/repos/$USER/scan-demo/pulls/$FIX_PR/merge" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' -d '{"method":"merge"}'
expect "manual dependabot rescan after merge" 200 -X POST "$DEP/scan" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' -d '{}'
step "lodash alerts fixed after merge+rescan" bash -c "
  acurl '$DEP/alerts?state=fixed'  | jq -e '[.alerts[] | select(.package_name==\"lodash\")] | length == 2' >/dev/null"
step "express alert still open" bash -c "
  acurl '$DEP/alerts?state=open'  | grep -q 'express'"

# --- fix the eval() finding -> code alert becomes fixed ---
step "push fix removing eval()" bash -c "
  cd '$WORK/scan-demo' && git pull -q origin main \
  && sed -i '/eval(userInput)/d' src/app.js \
  && git add -A && git commit -qm 'Remove eval() call' \
  && git -c http.extraHeader='$AUTH_HEADER' push -q origin main"
step "js-eval alert fixed after push" bash -c "
  acurl '$CS/alerts?state=fixed&rule=js-eval'  | jq -e '[.alerts[] | select(.number==$EVAL_N)] | length == 1' >/dev/null"
step "js-sql-concat alert still open" bash -c "
  acurl '$CS/alerts?state=open&rule=js-sql-concat'  | jq -e '.alerts | length == 1' >/dev/null"

# --- secret-shaped file via WEB (git push would block it) ---
expect "create secret file via web" 201 -X POST "$BASE/api/v1/repos/$USER/scan-demo/git/files" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' \
  -d '{"path":"config/keys.txt","content":"aws_access_key_id = AKIAIOSFODNN7EXAMPLE\n","message":"Add test keys (example key only)","mode":"create"}'
sleep 3
step "secret code-scanning alert appears" bash -c "
  acurl '$CS/alerts?state=open'  | grep -q 'secret-aws-access-key'"

# --- regression: manual scans still work ---
expect "manual code scan" 200 -X POST "$CS/scan" \
  -H "$AUTH_HDR" -H 'Content-Type: application/json' -d '{}'
step "manual code scan reports counts" bash -c "
  jq -e '.scan.filesScanned >= 4 and .scan.findings >= 1' '$WORK/resp.json' >/dev/null"

echo ""
echo "PASS: $PASS  FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED STEPS:$FAILED_STEPS"
  echo "--- backend log (tail):"; tail -30 "$WORK/backend.log" | sed 's/^/    /'
  exit 1
fi
echo "All P2-B E2E checks passed."
