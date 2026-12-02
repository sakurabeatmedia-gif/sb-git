#!/bin/bash
# SB Git backend end-to-end test (COLLAB scope).
# Exercises issues/labels/milestones, PRs (review/merge squash/auto-close/
# branch-protection gating/CODEOWNERS), Actions + local runner, webhooks,
# orgs+teams, discussions, gists, releases, search, notifications, wiki,
# projects, insights, repo settings and security — with curl + real git CLI.
# No mock data. Every step prints PASS/FAIL; exits non-zero if any step fails.
# Prereq: npm run build has been run (dist/index.js exists).
# Isolation: the backend + runner run against a fresh throwaway database
# (`sbgit_e2e`) and throwaway REPOS_DIR/RELEASES_DIR/runner work dirs —
# the seed/production database and data/repos are never touched. If port
# 3001, 3443 or 18765 is already in use, the script FAILS instead of
# killing the process that owns the port.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
WORK="$(mktemp -d /tmp/sbgit-collab-e2e-XXXXXX)"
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

# expect <name> <expected-http-code> <curl-args...>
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

jget() { jq -r "$2" "$1" 2>/dev/null; }

# expect_json <name> <jq-expr-true> — checks last resp.json satisfies expr
expect_json() {
  local name="$1"; local expr="$2"
  if jq -e "$expr" "$WORK/resp.json" >/dev/null 2>&1; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name"
    echo "FAIL: $name"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}

cleanup() {
  # Kill the runner's whole process group: tsx spawns a child node that
  # would otherwise survive `kill $RUNNER_PID` and keep polling forever
  # (orphaned runners from earlier runs did exactly that). The group
  # kill is only used when the runner really is its own group leader
  # (it is started with setsid below).
  if [ -n "${RUNNER_PID:-}" ]; then
    if [ "$(ps -o pgid= -p "$RUNNER_PID" 2>/dev/null | tr -d ' ')" = "$RUNNER_PID" ]; then
      kill -- -"$RUNNER_PID" 2>/dev/null || true
    else
      kill "$RUNNER_PID" 2>/dev/null || true
    fi
  fi
  [ -n "${WEBHOOK_PID:-}" ] && kill "$WEBHOOK_PID" 2>/dev/null
  [ -n "${BACKEND_PID:-}" ] && kill "$BACKEND_PID" 2>/dev/null && wait "$BACKEND_PID" 2>/dev/null
  # Drop the throwaway test database and its repos (best effort — the
  # seed/production database is never touched here).
  if [ -n "${E2E_MAINT_URL:-}" ] && [ -n "${E2E_DB:-}" ]; then
    psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" 2>/dev/null || true
  fi
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  [ -n "${E2E_RELEASES_DIR:-}" ] && rm -rf "$E2E_RELEASES_DIR"
  [ -n "${E2E_RUNNER_DIR:-}" ] && rm -rf "$E2E_RUNNER_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }

# --- E2E isolation: never touch the seed/production database or repos ---
# Same approach as CORE's test-e2e.sh: a fresh `sbgit_e2e` database
# created with the same credentials the backend uses, and fresh mktemp
# dirs for repos, release assets and the Actions runner work dir. If the
# test database cannot be created, FAIL loudly — never fall back to the
# seed/production database.
E2E_DB="sbgit_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-collab-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-collab-e2e-releases-XXXXXX)"
E2E_RUNNER_DIR="$(mktemp -d /tmp/sbgit-collab-e2e-runner-XXXXXX)"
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

# Port 3001 is the SB Git backend port by contract (3443 is its HTTPS
# port). If either is already in use, FAIL with a clear message — this
# script never kills processes it did not start.
for _port in 3001 3443; do
  if ss -ltn 2>/dev/null | grep -q ":$_port "; then
    echo "FAIL: port $_port is already in use — stop the dev backend (or whatever owns port $_port) first, then re-run. This script never kills other processes."
    exit 1
  fi
done

echo "== starting backend (PORT 3001, RATE_LIMIT_GLOBAL=10000, RUNNER_TOKEN set) =="
# Throwaway JWT secret (same defect as test-e2e-actions.sh): env.ts
# ALLOW_INSECURE_DEFAULTS only fills its own config, never
# process.env — collab-shared.ts requireSecret() reads process.env
# directly at module load and throws without a real >=32-char secret,
# so a fresh clone + clean env crashes the backend (and the runner,
# which also imports collab-shared) at startup. Generate a random
# per-run throwaway secret when none is supplied (never written to a
# file); a caller-supplied ADMIN_JWT_SECRET is respected as-is.
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
RUNNER_TOKEN="e2e-runner-token-1234567890" PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" RATE_LIMIT_GLOBAL=10000 node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  curl -s "$BASE/health" | grep -q '"ok":true' && break
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"

SUFFIX="$(date +%s)"
U1="col1-$SUFFIX"
U2="col2-$SUFFIX"
PW="collab-password-123"

expect "signup user1" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"email\":\"$U1@example.com\",\"password\":\"$PW\"}"
T1=$(jget "$WORK/resp.json" '.token')
[ -n "$T1" ] && [ "$T1" != "null" ] || { echo "FAIL: no token user1"; exit 1; }

expect "signup user2" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"email\":\"$U2@example.com\",\"password\":\"$PW\"}"
T2=$(jget "$WORK/resp.json" '.token')
[ -n "$T2" ] && [ "$T2" != "null" ] || { echo "FAIL: no token user2"; exit 1; }

expect "create PAT user1" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"e2e","scopes":["repo"]}'
PAT1=$(jget "$WORK/resp.json" '.token')
case "$PAT1" in sbgit_pat_*) ;; *) echo "FAIL: bad PAT format"; exit 1;; esac
AUTH1="Authorization: Basic $(printf 'x:%s' "$PAT1" | base64)"

expect "create repo collab" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"collab","description":"Collab E2E repo","visibility":"public","init_readme":true}'
# NOTE: init_readme:true verifies CORE's commit-tree fix (author via
# GIT_AUTHOR_* env, not the --author flag). It used to 500; if it fails
# again here, the CORE bug has regressed.

# --- push workflow + CODEOWNERS + package.json to main ---
step "clone repo" git clone -q "$BASE/$U1/collab.git" "$WORK/wc"
mkdir -p "$WORK/wc/.github/workflows"
cat > "$WORK/wc/.github/workflows/ci.yml" <<'EOF'
name: CI
on:
  push:
  workflow_dispatch:
    inputs:
      greeting:
        description: Greeting word
        required: false
        default: hello
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Say hi
        run: echo "$GREETING from CI step one"
        env:
          GREETING: ${{ inputs.greeting }}
      - name: Secret check
        run: echo "token is $MY_SECRET"
      - name: Second echo
        run: echo second-step-ok
EOF
printf '* @%s\n*.md @%s\n' "$U2" "$U2" > "$WORK/wc/.github/CODEOWNERS"
printf '{"name":"collab","version":"1.0.0","dependencies":{"lodash":"^4.17.21"}}' > "$WORK/wc/package.json"
printf '# Collab\n' > "$WORK/wc/README.md"
step "push workflow + codeowners + package.json" bash -c "
  cd '$WORK/wc' && git config user.name '$U1' && git config user.email '$U1@example.com' \
  && git add -A && git commit -qm 'Add CI workflow, CODEOWNERS, package.json' \
  && git -c http.extraHeader='$AUTH1' push -q origin main"

# --- labels / milestones / issues ---
expect "create label bug" 200 -X POST "$BASE/api/v1/repos/$U1/collab/labels" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"bug","color":"d73a4a","description":"Something is broken"}'
expect "create milestone v1" 200 -X POST "$BASE/api/v1/repos/$U1/collab/milestones" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"title":"v1.0","description":"First release"}'
MS_ID=$(jget "$WORK/resp.json" '.milestone.id')

expect "create issue #1 assigned to user2" 200 -X POST "$BASE/api/v1/repos/$U1/collab/issues" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"title\":\"Fix the widget\",\"body\":\"The widget is broken @${U2}\",\"assignee\":\"$U2\",\"milestone_id\":\"$MS_ID\",\"labels\":[\"bug\"]}"
expect_json "issue #1 has label bug + assignee" '.issue.number == 1 and .issue.labels[0].name == "bug" and .issue.assignee == "'"$U2"'"'

expect "list issues (open)" 200 "$BASE/api/v1/repos/$U1/collab/issues?state=open" -H "Authorization: Bearer $T1"
expect_json "issue list contains #1" '.issues | length == 1'
expect "list issues filtered by label" 200 "$BASE/api/v1/repos/$U1/collab/issues?label=bug" -H "Authorization: Bearer $T1"
expect "comment on issue #1 (user2)" 200 -X POST "$BASE/api/v1/repos/$U1/collab/issues/1/comments" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"body":"Looking into it"}'
expect "close issue #1" 200 -X PATCH "$BASE/api/v1/repos/$U1/collab/issues/1" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"state":"closed","close_reason":"completed"}'
expect_json "issue #1 closed" '.issue.state == "closed"'
expect "reopen issue #1" 200 -X PATCH "$BASE/api/v1/repos/$U1/collab/issues/1" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"state":"open"}'
expect "milestone progress shows 1 open" 200 "$BASE/api/v1/repos/$U1/collab/milestones" -H "Authorization: Bearer $T1"
expect_json "milestone total 1 open 1" '.milestones[0].total == 1 and .milestones[0].open == 1'

# user2 inbox: assignment + mention notifications
expect "user2 notifications inbox" 200 "$BASE/api/v1/notifications" -H "Authorization: Bearer $T2"
expect_json "user2 inbox has assign notification" '.notifications | map(.reason) | contains(["assign"])'
expect "user2 notifications filtered unread" 200 "$BASE/api/v1/notifications?unread=true" -H "Authorization: Bearer $T2"
expect "user2 notifications grouped by repo" 200 "$BASE/api/v1/notifications?group=repo" -H "Authorization: Bearer $T2"
expect_json "grouped inbox has repo group" '.groups | length >= 1'

# --- branch protection: require 1 review + status checks on main ---
expect "set branch protection on main" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/branches/main/protection" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"require_reviews":true,"required_approvals":1,"require_status_checks":true,"block_force_push":true,"block_deletion":true}'

# --- feature branch + PR #1 (squash merge, auto-close issue) ---
step "create feature branch + push change" bash -c "
  cd '$WORK/wc' && git checkout -qb feature-widget && printf 'console.log(\"widget v2\");\n' > app.js \
  && printf '# Widget docs\n' > docs.md && git add -A && git commit -qm 'Widget v2' \
  && git -c http.extraHeader='$AUTH1' push -q origin feature-widget"
expect "create PR #1" 200 -X POST "$BASE/api/v1/repos/$U1/collab/pulls" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"base":"main","head":"feature-widget","title":"Widget v2","body":"Fixes #1"}'
expect "get PR #1 diff" 200 "$BASE/api/v1/repos/$U1/collab/pulls/1" -H "Authorization: Bearer $T1"
expect_json "PR #1 diff has app.js + mergeable computed" '.diff.files | map(.path) | contains(["app.js"])'
expect "PR #1 codeowners include user2" 200 "$BASE/api/v1/repos/$U1/collab/pulls/1/codeowners" -H "Authorization: Bearer $T1"
expect_json "codeowners auto-assigned user2" '.codeowners | contains(["'"$U2"'"])'
expect "merge PR #1 blocked (no review, no checks)" 409 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/1/merge" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"method":"squash"}'
expect "user2 approves PR #1" 200 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/1/reviews" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"state":"approve","body":"Looks good"}'
expect "merge PR #1 still blocked (no status checks yet)" 409 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/1/merge" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"method":"squash"}'

# --- Actions: secret (never returned), dispatch, runner ---
expect "create action secret MY_SECRET" 200 -X POST "$BASE/api/v1/repos/$U1/collab/actions/secrets" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"MY_SECRET","value":"e2e-secret-value-xyz"}'
expect "list secrets does not return value" 200 "$BASE/api/v1/repos/$U1/collab/actions/secrets" -H "Authorization: Bearer $T1"
step "secret value not leaked in list" bash -c "! grep -q 'e2e-secret-value-xyz' '$WORK/resp.json'"
expect "create action variable" 200 -X POST "$BASE/api/v1/repos/$U1/collab/actions/variables" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"BUILD_ENV","value":"test"}'
expect "list workflows" 200 "$BASE/api/v1/repos/$U1/collab/actions/workflows" -H "Authorization: Bearer $T1"
expect_json "workflow CI parsed with dispatch input" '.workflows | map(.name) | contains(["CI"])'
expect "dispatch CI workflow on feature-widget" 200 -X POST "$BASE/api/v1/repos/$U1/collab/actions/workflows/ci.yml/dispatch" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"ref":"feature-widget","inputs":{"greeting":"howdy"}}'
RUN_ID=$(jget "$WORK/resp.json" '.run.id')
[ -n "$RUN_ID" ] && [ "$RUN_ID" != "null" ] || { echo "FAIL: no run id"; exit 1; }

echo "== starting local runner =="
# setsid puts the runner in its own process group so cleanup can kill
# the whole tree (tsx spawns a child node). REPOS_DIR + RUNNER_WORK_DIR
# point at the throwaway dirs so the runner never touches production
# repos or the shared /tmp/sbgit-runner work dir.
RUNNER_TOKEN="e2e-runner-token-1234567890" RUNNER_POLL_MS=2000 REPOS_DIR="$E2E_REPOS_DIR" RUNNER_WORK_DIR="$E2E_RUNNER_DIR" setsid "$BACKEND/node_modules/.bin/tsx" "$BACKEND/src/runner.ts" >"$WORK/runner.log" 2>&1 &
RUNNER_PID=$!
RUN_OK=""
for i in $(seq 1 40); do
  sleep 3
  ST=$(curl -s "$BASE/api/v1/repos/$U1/collab/actions/runs/$RUN_ID" -H "Authorization: Bearer $T1" | jq -r '.run.status')
  [ "$ST" = "completed" ] && { RUN_OK=1; break; }
done
step "action run completed" bash -c "[ -n '$RUN_OK' ]"
expect "run detail shows success" 200 "$BASE/api/v1/repos/$U1/collab/actions/runs/$RUN_ID" -H "Authorization: Bearer $T1"
expect_json "run conclusion success" '.run.conclusion == "success"'
expect_json "run log has real echo output" '.run.jobs[0].log_text | test("second-step-ok")'
step "secret masked in run log" bash -c "! curl -s '$BASE/api/v1/repos/$U1/collab/actions/runs/$RUN_ID' -H 'Authorization: Bearer $T1' | grep -q 'e2e-secret-value-xyz'"
HEAD_SHA=$(curl -s "$BASE/api/v1/repos/$U1/collab/pulls/1" -H "Authorization: Bearer $T1" | jq -r '.diff.head_sha')
expect "commit checks show success" 200 "$BASE/api/v1/repos/$U1/collab/git/commits/$HEAD_SHA/checks" -H "Authorization: Bearer $T1"
expect_json "checks state success" '.state == "success"'

expect "merge PR #1 squash now succeeds" 200 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/1/merge" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"method":"squash"}'
expect_json "merge returned squash sha" '.merged == true and .method == "squash" and (.closed_issues | contains([1]))'
expect "issue #1 auto-closed by merge" 200 "$BASE/api/v1/repos/$U1/collab/issues/1" -H "Authorization: Bearer $T1"
expect_json "issue #1 state closed after merge" '.issue.state == "closed"'
step "squashed commit on main" bash -c "curl -s '$BASE/api/v1/repos/$U1/collab/git/commits?ref=main' | grep -q 'Widget v2'"
expect "revert merged PR #1 creates revert PR" 200 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/1/revert" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
expect_json "revert PR created" '.pull.number == 2 and (.revert_branch | test("revert-1"))'
expect "close revert PR #2" 200 -X POST "$BASE/api/v1/repos/$U1/collab/pulls/2/close" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'

# --- webhooks: local capture server ---
mkdir -p "$WORK/hook"
cat > "$WORK/hook/server.py" <<'PY'
import http.server, os
HERE = os.path.dirname(os.path.abspath(__file__))
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n)
        with open(os.path.join(HERE, 'CAPTURED'), 'a') as f:
            f.write(self.headers.get('X-GitHub-Event','?') + ' ' + self.headers.get('X-Hub-Signature-256','') + ' ' + body.decode('utf-8', 'replace') + '\n')
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', 18765), H).serve_forever()
PY
# Launch from the main shell (NOT in a ( ) subshell: bash runs the EXIT
# trap when a subshell exits, which would kill the backend + delete $WORK).
# Port 18765 is this script's webhook capture port — fail fast if
# something already owns it instead of silently testing a stale server.
if ss -ltn 2>/dev/null | grep -q ':18765 '; then
  echo "FAIL: port 18765 is already in use (a previous webhook capture server?) — stop it first, then re-run. This script never kills other processes."
  exit 1
fi
python3 "$WORK/hook/server.py" >"$WORK/hook/server.log" 2>&1 &
WEBHOOK_PID=$!
sleep 1
expect "create webhook" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/webhooks" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"url":"http://127.0.0.1:18765/hook","secret":"hook-secret-123","events":["issues","ping"]}'
HOOK_ID=$(jget "$WORK/resp.json" '.webhook.id')
expect "webhook ping" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/webhooks/$HOOK_ID/ping" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
expect_json "ping delivery success" '.delivery.success == true'
step "capture server got ping with HMAC" bash -c "grep -q 'ping sha256=' '$WORK/hook/CAPTURED'"
expect "create issue #2 (fires webhook)" 200 -X POST "$BASE/api/v1/repos/$U1/collab/issues" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"title":"Second issue","body":"webhook test"}'
sleep 1
step "capture server got issues event" bash -c "grep -q 'issues sha256=' '$WORK/hook/CAPTURED'"
expect "list webhook deliveries" 200 "$BASE/api/v1/repos/$U1/collab/settings/webhooks/$HOOK_ID/deliveries" -H "Authorization: Bearer $T1"
expect_json "deliveries recorded" '.deliveries | length >= 2'
DID=$(jget "$WORK/resp.json" '.deliveries[0].id')
expect "redeliver first delivery" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/webhooks/$HOOK_ID/deliveries/$DID/redeliver" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
expect_json "redelivery success" '.delivery.success == true and .delivery.redelivery_of != null'

# --- collaborators / deploy keys ---
expect "add user2 as collaborator (Write)" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/collaborators" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"role\":\"Write\"}"
expect "list collaborators" 200 "$BASE/api/v1/repos/$U1/collab/settings/collaborators" -H "Authorization: Bearer $T1"
expect_json "collaborator user2 listed" '.collaborators | map(.username) | contains(["'"$U2"'"])'
expect "add deploy key" 200 -X POST "$BASE/api/v1/repos/$U1/collab/settings/deploy-keys" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"title":"ci-key","key":"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJlCI test-key"}'
expect_json "deploy key fingerprint shown" '.deploy_key.fingerprint | test("^SHA256:")'

# --- wiki ---
expect "create wiki page" 200 -X PUT "$BASE/api/v1/repos/$U1/collab/wiki/Home" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"content":"# Home\nWelcome to the wiki.","message":"Create home"}'
expect "get wiki page" 200 "$BASE/api/v1/repos/$U1/collab/wiki/Home" -H "Authorization: Bearer $T1"
expect_json "wiki content real" '.content | test("Welcome to the wiki")'
expect "list wiki pages" 200 "$BASE/api/v1/repos/$U1/collab/wiki" -H "Authorization: Bearer $T1"

# --- projects ---
expect "create project" 200 -X POST "$BASE/api/v1/repos/$U1/collab/projects" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"title":"Launch board"}'
PROJ_ID=$(jget "$WORK/resp.json" '.project.id')
expect "add issue #2 to project" 200 -X POST "$BASE/api/v1/repos/$U1/collab/projects/$PROJ_ID/items" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"type":"issue","number":2}'
ITEM_ID=$(jget "$WORK/resp.json" '.item.id')
expect "add draft item" 200 -X POST "$BASE/api/v1/repos/$U1/collab/projects/$PROJ_ID/items" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"type":"draft","title":"Draft idea"}'
expect "move item to Done" 200 -X PATCH "$BASE/api/v1/repos/$U1/collab/projects/$PROJ_ID/items/$ITEM_ID" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"status":"Done"}'
expect "project board view" 200 "$BASE/api/v1/repos/$U1/collab/projects/$PROJ_ID?view=board" -H "Authorization: Bearer $T1"
expect_json "board has Done column with item" '.board.Done | length == 1'
expect "project table view" 200 "$BASE/api/v1/repos/$U1/collab/projects/$PROJ_ID?view=table" -H "Authorization: Bearer $T1"

# --- discussions ---
expect "create Q&A discussion" 200 -X POST "$BASE/api/v1/repos/$U1/collab/discussions" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"category":"Q&A","title":"How do I run CI?","body":"Please explain"}'
expect "comment on discussion" 200 -X POST "$BASE/api/v1/repos/$U1/collab/discussions/1/comments" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"body":"Run the runner with RUNNER_TOKEN set."}'
CID=$(jget "$WORK/resp.json" '.comment.id')
expect "upvote discussion" 200 -X POST "$BASE/api/v1/repos/$U1/collab/discussions/1/upvote" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{}'
expect "mark comment as answer" 200 -X POST "$BASE/api/v1/repos/$U1/collab/discussions/1/answer/$CID" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
expect "convert discussion to issue" 200 -X POST "$BASE/api/v1/repos/$U1/collab/discussions/1/convert-to-issue" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
expect_json "converted issue number 3" '.issue_number == 3'

# --- gists ---
expect "create gist" 200 -X POST "$BASE/api/v1/gists" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"hello gist","public":true,"files":{"hello.js":{"content":"console.log(1);"},"note.md":{"content":"# note"}}}'
GIST_ID=$(jget "$WORK/resp.json" '.gist.id')
expect_json "gist has 2 files" '.gist.files | length == 2'
expect "edit gist (new revision)" 200 -X PATCH "$BASE/api/v1/gists/$GIST_ID" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"files":{"hello.js":{"content":"console.log(2);"},"note.md":{"content":"# note"}}}'
expect "gist revisions = 2 commits" 200 "$BASE/api/v1/gists/$GIST_ID/revisions" -H "Authorization: Bearer $T1"
expect_json "two revisions" '.revisions | length == 2'
expect "user2 forks gist" 200 -X POST "$BASE/api/v1/gists/$GIST_ID/fork" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{}'
expect "user2 stars gist" 200 -X POST "$BASE/api/v1/gists/$GIST_ID/star" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{}'
expect "comment on gist" 200 -X POST "$BASE/api/v1/gists/$GIST_ID/comments" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"body":"Nice gist"}'

# --- releases ---
expect "create release v1.0.0 from tag" 200 -X POST "$BASE/api/v1/repos/$U1/collab/releases" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"tag_name":"v1.0.0","name":"v1.0.0","body":"First release"}'
REL_ID=$(jget "$WORK/resp.json" '.release.id')
printf 'fake-binary-content' > "$WORK/asset.bin"
expect "upload release asset (multipart)" 200 -X POST "$BASE/api/v1/repos/$U1/collab/releases/$REL_ID/assets" \
  -H "Authorization: Bearer $T1" -F "file=@$WORK/asset.bin;filename=asset.bin"
AID=$(jget "$WORK/resp.json" '.asset.id')
step "download asset matches" bash -c "curl -s '$BASE/api/v1/repos/$U1/collab/releases/$REL_ID/assets/$AID/download' -H 'Authorization: Bearer $T1' | grep -q 'fake-binary-content'"
expect "delete asset" 200 -X DELETE "$BASE/api/v1/repos/$U1/collab/releases/$REL_ID/assets/$AID" \
  -H "Authorization: Bearer $T1"

# --- orgs + teams ---
ORG="org-$SUFFIX"
expect "create org" 200 -X POST "$BASE/api/v1/orgs" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"slug\":\"$ORG\",\"name\":\"Test Org\"}"
expect "invite user2 to org" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"role\":\"member\"}"
expect "create team devs" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"Developers","slug":"devs"}'
expect "add user2 to team" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams/devs/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\"}"
expect "create org repo" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"org-repo","visibility":"public"}'
expect "grant team Write on org repo" 200 -X POST "$BASE/api/v1/orgs/$ORG/teams/devs/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$ORG/org-repo\",\"permission\":\"Write\"}"
expect "user2 creates issue in org repo via team role" 200 -X POST "$BASE/api/v1/repos/$ORG/org-repo/issues" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"title":"Org issue","body":"via team"}'
expect "org audit log has entries" 200 "$BASE/api/v1/orgs/$ORG/audit-log" -H "Authorization: Bearer $T1"
expect_json "audit log non-empty" '.audit_log | length >= 3'
expect "get org profile" 200 "$BASE/api/v1/orgs/$ORG" -H "Authorization: Bearer $T1"

# --- 3b: org-repo creator is NOT automatically Admin ---
# U1 created the org and the org repos above, so U1 is creator + org
# owner. Demote U1 to plain member (U2 must be owner first to do the
# demotion), then U1 must lose every Admin power while keeping member
# Read access; removing U1 from the org must remove private-repo read
# too. The existing org-repo is public, so the fixture below is a
# second, private org repo.
expect "create private org repo (3b fixture)" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"org-priv","visibility":"private"}'
expect "creator+owner can PATCH private org repo (baseline)" 200 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"baseline"}'
expect "promote user2 to org owner" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U2\",\"role\":\"owner\"}"
expect "org owner demotes creator to plain member" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"member\"}"
expect "demoted creator cannot PATCH private org repo" 403 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"should fail"}'
expect "demoted creator cannot PATCH public org repo either" 403 -X PATCH "$BASE/api/v1/repos/$ORG/org-repo" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"should fail"}'
expect "demoted creator gets 404 on settings features (Admin-gated)" 404 "$BASE/api/v1/repos/$ORG/org-priv/settings/features" \
  -H "Authorization: Bearer $T1"
expect "demoted creator cannot DELETE org repo" 403 -X DELETE "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"name":"org-priv"}'
expect "demoted creator cannot transfer org repo" 403 -X POST "$BASE/api/v1/repos/$ORG/org-priv/transfer" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"owner\":\"$U1\"}"
expect "demoted creator still READS private org repo (member baseline)" 200 "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1"
expect "org owner can still PATCH org repo" 200 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"description":"owner still admin"}'
expect "org owner adds demoted creator as explicit collaborator Admin" 200 -X POST "$BASE/api/v1/repos/$ORG/org-priv/settings/collaborators" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"Admin\"}"
expect "explicit collaborator Admin can PATCH again" 200 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"explicit admin"}'
expect "org owner removes explicit collaborator row" 200 -X DELETE "$BASE/api/v1/repos/$ORG/org-priv/settings/collaborators/$U1" \
  -H "Authorization: Bearer $T2"
expect "creator without explicit row cannot PATCH again" 403 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"should fail again"}'
expect "org owner removes creator from org entirely" 200 -X DELETE "$BASE/api/v1/orgs/$ORG/members/$U1" \
  -H "Authorization: Bearer $T2"
# INTERAKSI 3a×3b (digabung 2026-12-02): perbaikan oracle 3a membuat
# loadRepoOr404 menjawab 404 — bukan 403 — untuk user login tanpa hak
# baca pada repo privat. Removed creator sudah tidak punya hak baca
# apa pun (bukan anggota org lagi), jadi GET repo privat = 404.
# (PATCH di bawah tetap 403: route PATCH repo memakai getRepo + cek
# Admin langsung, tanpa gerbang oracle — itu perilaku route tersebut,
# bukan hak baca.)
expect "removed creator cannot READ private org repo anymore" 404 "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1"
expect "removed creator cannot PATCH private org repo" 403 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"should fail"}'

# --- 3c: removing an org member revokes their collaborator grants ---
# Regression test (temuan verifikasi live 2026-12-02 17:27 WIB): a
# removed member kept their explicit collaborator Admin grant on the
# org's private repo, so GET still returned 200 until the grant was
# revoked manually (DELETE collaborators). Removing the member must
# now revoke the grant on every repo of that org. Grants on personal
# repos (outside the org) must survive the removal.
expect "re-invite creator to org as member" 200 -X POST "$BASE/api/v1/orgs/$ORG/members" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"member\"}"
expect "org owner grants creator collaborator Admin on private org repo" 200 -X POST "$BASE/api/v1/repos/$ORG/org-priv/settings/collaborators" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"Admin\"}"
expect "collaborator Admin can PATCH private org repo (grant effective)" 200 -X PATCH "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"description":"collab admin again"}'
expect "user2 creates private personal repo (grant must survive)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d '{"name":"personal-keep","description":"personal repo","visibility":"private"}'
expect "user2 grants user1 collaborator Write on personal repo" 200 -X POST "$BASE/api/v1/repos/$U2/personal-keep/settings/collaborators" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$U1\",\"role\":\"Write\"}"
expect "user1 reads private personal repo via collaborator grant (baseline)" 200 "$BASE/api/v1/repos/$U2/personal-keep" \
  -H "Authorization: Bearer $T1"
expect "org owner removes creator from org again" 200 -X DELETE "$BASE/api/v1/orgs/$ORG/members/$U1" \
  -H "Authorization: Bearer $T2"
expect "removed member cannot READ private org repo anymore (grant revoked)" 404 "$BASE/api/v1/repos/$ORG/org-priv" \
  -H "Authorization: Bearer $T1"
expect "org collaborators list loads after removal" 200 "$BASE/api/v1/repos/$ORG/org-priv/settings/collaborators" \
  -H "Authorization: Bearer $T2"
expect_json "org collaborators list excludes removed member" '.collaborators | map(.username) | index("'"$U1"'") == null'
expect "removed member still READS private personal repo (grant survives)" 200 "$BASE/api/v1/repos/$U2/personal-keep" \
  -H "Authorization: Bearer $T1"
expect "personal repo collaborators list loads after removal" 200 "$BASE/api/v1/repos/$U2/personal-keep/settings/collaborators" \
  -H "Authorization: Bearer $T2"
expect_json "personal collaborators list still has removed member" '.collaborators | map(.username) | contains(["'"$U1"'"])'

# --- search qualifiers ---
expect "search repos stars qualifier" 200 "$BASE/api/v1/search?q=collab&type=repos" -H "Authorization: Bearer $T1"
expect "search issues is:closed" 200 "$BASE/api/v1/search?q=is:closed&type=issues&repo=$U1/collab" -H "Authorization: Bearer $T1"
expect_json "closed search finds #1" '.results | map(.number) | contains([1])'
expect "search issues label qualifier" 200 "$BASE/api/v1/search?q=label:bug&type=issues" -H "Authorization: Bearer $T1"
expect "search code (scoped, ripgrep)" 200 "$BASE/api/v1/search?q=widget&type=code&repo=$U1/collab" -H "Authorization: Bearer $T1"
expect_json "code search finds app.js" '.results | map(.path) | contains(["app.js"])'
expect "search users" 200 "$BASE/api/v1/search?q=$U2&type=users" -H "Authorization: Bearer $T1"

# --- notifications triage ---
NOTIF_IDS=$(curl -s "$BASE/api/v1/notifications?unread=true" -H "Authorization: Bearer $T2" | jq -r '.notifications[0:2] | map(.id) | join(",")')
if [ -n "$NOTIF_IDS" ]; then
  IDS_JSON=$(curl -s "$BASE/api/v1/notifications?unread=true" -H "Authorization: Bearer $T2" | jq -c '[.notifications[0:2][].id]')
  expect "user2 bulk triage (done)" 200 -X POST "$BASE/api/v1/notifications/triage" \
    -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
    -d "{\"ids\":$IDS_JSON,\"action\":\"done\"}"
fi
expect "user2 mark all read" 200 -X POST "$BASE/api/v1/notifications/read-all" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -d '{}'
expect "user2 unsubscribe from repo" 200 -X POST "$BASE/api/v1/notifications/unsubscribe" \
  -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$U1/collab\"}"

# --- insights ---
expect "insights pulse" 200 "$BASE/api/v1/repos/$U1/collab/insights/pulse" -H "Authorization: Bearer $T1"
expect_json "pulse counts real" '.merged_prs >= 1 and .closed_issues >= 1'
expect "insights contributors" 200 "$BASE/api/v1/repos/$U1/collab/insights/contributors" -H "Authorization: Bearer $T1"
expect_json "contributors include user1" '.contributors | map(.name) | contains(["'"$U1"'"])'
expect "insights commits/week" 200 "$BASE/api/v1/repos/$U1/collab/insights/commits" -H "Authorization: Bearer $T1"
expect "insights frequency" 200 "$BASE/api/v1/repos/$U1/collab/insights/frequency" -H "Authorization: Bearer $T1"
expect "insights traffic" 200 "$BASE/api/v1/repos/$U1/collab/insights/traffic" -H "Authorization: Bearer $T1"
expect "insights network" 200 "$BASE/api/v1/repos/$U1/collab/insights/network" -H "Authorization: Bearer $T1"
expect "insights community" 200 "$BASE/api/v1/repos/$U1/collab/insights/community" -H "Authorization: Bearer $T1"
expect_json "community sees README" '.checklist | map(select(.name=="README"))[0].present == true'
expect "activity feed" 200 "$BASE/api/v1/activity?repo=$U1/collab" -H "Authorization: Bearer $T1"

# --- security ---
expect "security overview" 200 "$BASE/api/v1/repos/$U1/collab/security/overview" -H "Authorization: Bearer $T1"
# P2-B (commit 5f7590e) mengaktifkan code scanning (SAST-lite) — ekspektasi
# lama `.code_scanning.enabled == false` sudah salah sejak itu dan BUKAN
# regresi (lihat backend/src/routes/security.ts: overview mengembalikan
# enabled:true + engine "SB Git pattern scanner (SAST-lite)" + open_alerts).
# Jangan ubah perilaku backend agar tes lama lolos; yang diperbarui di sini
# adalah ekspektasinya, ke nilai jujur yang sekarang.
expect_json "overview: code scanning enabled (P2-B SAST-lite)" '.code_scanning.enabled == true and (.code_scanning.engine | test("SAST-lite")) and .code_scanning.open_alerts >= 0'
expect "security policy (no SECURITY.md yet)" 404 "$BASE/api/v1/repos/$U1/collab/security/policy" -H "Authorization: Bearer $T1"
expect "dependency graph refresh" 200 "$BASE/api/v1/repos/$U1/collab/security/dependencies?refresh=true" -H "Authorization: Bearer $T1"
expect_json "lodash dep found" '.dependencies | map(.name) | contains(["lodash"])'
expect "SBOM export" 200 "$BASE/api/v1/repos/$U1/collab/security/sbom" -H "Authorization: Bearer $T1"
expect_json "SBOM is SPDX with lodash" '.spdxVersion == "SPDX-2.3" and (.packages | map(.name) | contains(["lodash"]))'
expect "private vulnerability report" 200 -X POST "$BASE/api/v1/repos/$U1/collab/security/vulnerabilities" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d '{"title":"XSS in widget","body":"details","severity":"high"}'
expect "list vulnerability reports (maintainer)" 200 "$BASE/api/v1/repos/$U1/collab/security/vulnerabilities" -H "Authorization: Bearer $T1"
expect "vuln reports require auth" 401 "$BASE/api/v1/repos/$U1/collab/security/vulnerabilities"

# --- environments ---
expect "create environment production" 200 -X POST "$BASE/api/v1/repos/$U1/collab/actions/environments" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' \
  -d "{\"name\":\"production\",\"required_reviewers\":[\"$U2\"],\"wait_timer_seconds\":0}"
expect "list environments" 200 "$BASE/api/v1/repos/$U1/collab/actions/environments" -H "Authorization: Bearer $T1"

# --- re-run + cancel ---
expect "re-run completed run" 200 -X POST "$BASE/api/v1/repos/$U1/collab/actions/runs/$RUN_ID/rerun" \
  -H "Authorization: Bearer $T1" -H 'Content-Type: application/json' -d '{}'
RUN2_OK=""
for i in $(seq 1 40); do
  sleep 3
  ST=$(curl -s "$BASE/api/v1/repos/$U1/collab/actions/runs/$RUN_ID" -H "Authorization: Bearer $T1" | jq -r '.run.status')
  [ "$ST" = "completed" ] && { RUN2_OK=1; break; }
done
step "re-run completed again" bash -c "[ -n '$RUN2_OK' ]"

echo ""
echo "========================================"
echo "COLLAB E2E: PASS=$PASS FAIL=$FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED STEPS:$FAILED_STEPS"
  echo "Backend log tail:"
  tail -30 "$WORK/backend.log"
  exit 1
fi
echo "ALL COLLAB E2E STEPS PASSED"
exit 0
