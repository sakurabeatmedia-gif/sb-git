#!/bin/bash
# SB Git Actions end-to-end test — automatic triggers (A-1) + built-in
# actions (A-2). Tim SB Git Lanjutan, ronde 6.
#
# Starts the backend on HTTP 3001 + the local runner, then exercises,
# against a throwaway database and throwaway REPOS_DIR, with curl and
# the real git CLI (no mocks):
#   A-1 push trigger: push -> run created automatically (event push)
#   A-1 branch filter: workflow `branches: [main]` does NOT run on a
#       feature-branch push, DOES run on a main push
#   A-1 pull_request trigger: open PR -> run; push to head -> 2nd run
#       (synchronize); web file create -> push run (plumbing bypasses
#       git hooks, so the explicit trigger path is exercised too)
#   A-1 manual dispatch still works (regression)
#   A-2 setup-python runs (system python3 / python3.12)
#   A-2 cache: 1st run miss + save, 2nd run hit (stamp survives)
#   A-2 upload-artifact + download-artifact across two jobs, artifact
#       listed + downloadable via the API
#   A-2 unknown `uses:` still fails with a clear message
#
# Isolation: same pattern as test-e2e.sh — a fresh `sbgit_actions_e2e`
# database and mktemp dirs; the seed/production database and data/repos
# are never touched. Requires DATABASE_URL in the environment (the
# database user needs CREATEDB). If port 3001 is already in use, the
# script FAILS instead of killing the process that owns the port.
# Every step prints PASS/FAIL; exits non-zero if any step fails.
set -u
# Tools used below live in /usr/bin on this VM; background shells may
# start with a minimal PATH, so pin a sane one.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
WORK="$(mktemp -d /tmp/sbgit-actions-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>: runs it, counts PASS/FAIL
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

# wait_run <workflow-file> <event> <min-count> [timeout-secs]:
# polls the runs list until >= min-count runs exist for that workflow
# + event, then waits until the newest one is completed.
wait_run() {
  local wf="$1" ev="$2" min="$3" timeout="${4:-90}"
  local i n status
  for i in $(seq 1 "$timeout"); do
    sleep 3
    curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$wf")" -H "Authorization: Bearer $TOKEN" -o "$WORK/runs.json" || continue
    n=$(jq -r --arg ev "$ev" '[.runs[] | select(.event == $ev)] | length' "$WORK/runs.json" 2>/dev/null)
    [ "${n:-0}" -ge "$min" ] || continue
    status=$(jq -r --arg ev "$ev" '[.runs[] | select(.event == $ev)][0].status' "$WORK/runs.json" 2>/dev/null)
    [ "$status" = "completed" ] && return 0
  done
  return 1
}

# run_conclusion <workflow-file> <event>: conclusion of the newest run.
run_conclusion() {
  curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=$1" -H "Authorization: Bearer $TOKEN" |
    jq -r --arg ev "$2" '[.runs[] | select(.event == $ev)][0].conclusion // "?"'
}

# count_runs <workflow-file> <event>: number of runs for workflow+event.
count_runs() {
  curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=$1" -H "Authorization: Bearer $TOKEN" |
    jq -r --arg ev "$2" '[.runs[] | select(.event == $ev)] | length'
}

# run_log_contains <workflow-file> <event> <needle>: newest run's log.
run_log_contains() {
  local id
  id=$(curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=$1" -H "Authorization: Bearer $TOKEN" |
    jq -r --arg ev "$2" '[.runs[] | select(.event == $ev)][0].id // empty')
  [ -n "$id" ] || return 1
  curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs/$id/logs" -H "Authorization: Bearer $TOKEN" | grep -q "$3"
}

export -f wait_run run_conclusion run_log_contains count_runs
export BASE WORK

cleanup() {
  [ -n "${RUNNER_PID:-}" ] && kill "$RUNNER_PID" 2>/dev/null
  [ -n "${BACKEND_PID:-}" ] && kill "$BACKEND_PID" 2>/dev/null
  wait "${BACKEND_PID:-}" 2>/dev/null; wait "${RUNNER_PID:-}" 2>/dev/null
  if [ -n "${E2E_MAINT_URL:-}" ] && [ -n "${E2E_DB:-}" ]; then
    psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" 2>/dev/null || true
  fi
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  [ -n "${E2E_RELEASES_DIR:-}" ] && rm -rf "$E2E_RELEASES_DIR"
  [ -n "${E2E_CACHE_DIR:-}" ] && rm -rf "$E2E_CACHE_DIR"
  [ -n "${E2E_ARTIFACTS_DIR:-}" ] && rm -rf "$E2E_ARTIFACTS_DIR"
  [ -n "${E2E_RUNNER_DIR:-}" ] && rm -rf "$E2E_RUNNER_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }
[ -f dist/runner.js ] || { echo "dist/runner.js missing — run 'npm run build' first"; exit 1; }

E2E_DB="sbgit_actions_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-actions-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-actions-e2e-releases-XXXXXX)"
E2E_CACHE_DIR="$(mktemp -d /tmp/sbgit-actions-e2e-cache-XXXXXX)"
E2E_ARTIFACTS_DIR="$(mktemp -d /tmp/sbgit-actions-e2e-artifacts-XXXXXX)"
E2E_RUNNER_DIR="$(mktemp -d /tmp/sbgit-actions-e2e-runner-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  echo "FAIL: DATABASE_URL is not set — refusing to run against an unknown database."
  exit 1
fi
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
[ -n "$E2E_MAINT_URL" ] && [ -n "$E2E_DATABASE_URL" ] || { echo "FAIL: could not derive test database URLs"; exit 1; }
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: could not create isolated test database \"$E2E_DB\"."
  sed 's/^/  /' "$WORK/createdb.out" | head -10
  exit 1
fi
echo "== isolated test database: $E2E_DB | REPOS_DIR: $E2E_REPOS_DIR =="

if ss -ltn 2>/dev/null | grep -q ":3001 "; then
  echo "FAIL: port 3001 is already in use — stop the dev backend first. This script never kills other processes."
  exit 1
fi
echo "== starting backend (PORT 3001) + runner =="
# Throwaway JWT secret: collab-shared.ts requireSecret() reads
# process.env.ADMIN_JWT_SECRET directly at module load and throws when
# it is missing/shorter than 32 chars — env.ts ALLOW_INSECURE_DEFAULTS
# only fills its own config object and never writes process.env, so a
# fresh clone + clean env crashes the backend (and the runner, which
# also imports collab-shared) at startup. Generate a random per-run
# throwaway secret when none is supplied; it is never written to a
# file. A caller-supplied ADMIN_JWT_SECRET is respected as-is.
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  RUNNER_TOKEN="actions-e2e-runner-token" ALLOW_INSECURE_DEFAULTS=true PUBLIC_URL="http://127.0.0.1:3001" \
  RATE_LIMIT_GLOBAL=10000 ACTIONS_CACHE_DIR="$E2E_CACHE_DIR" ACTIONS_ARTIFACTS_DIR="$E2E_ARTIFACTS_DIR" \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"
RUNNER_TOKEN="actions-e2e-runner-token" RUNNER_POLL_MS=2000 RUNNER_WORK_DIR="$E2E_RUNNER_DIR" \
  REPOS_DIR="$E2E_REPOS_DIR" ACTIONS_CACHE_DIR="$E2E_CACHE_DIR" ACTIONS_ARTIFACTS_DIR="$E2E_ARTIFACTS_DIR" \
  PUBLIC_URL="http://127.0.0.1:3001" DATABASE_URL="$E2E_DATABASE_URL" ALLOW_INSECURE_DEFAULTS=true \
  node dist/runner.js >"$WORK/runner.log" 2>&1 &
RUNNER_PID=$!
sleep 2
step "runner polling" bash -c "grep -q 'polling' '$WORK/runner.log'"

SUFFIX="$(date +%s)"
USER="act$SUFFIX"
EMAIL="$USER@example.com"
PW="actions-e2e-password-123"
REPO="actions-e2e"
export USER REPO

expect "signup" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER\",\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
TOKEN=$(jget "$WORK/resp.json" '.token')
export TOKEN
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "FAIL: no token from signup"; exit 1; }
expect "create repo $REPO (init README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$REPO\",\"description\":\"Actions E2E repo\",\"visibility\":\"public\",\"init_readme\":true}"
expect "create PAT" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"e2e","scopes":["repo"]}'
PAT=$(jget "$WORK/resp.json" '.token')
case "$PAT" in sbgit_pat_*) ;; *) echo "FAIL: PAT has wrong format"; exit 1;; esac
AUTH_HEADER="Authorization: Basic $(printf ':%s' "$PAT" | base64)"

step "clone via HTTP" git clone -q "$BASE/$USER/$REPO.git" "$WORK/repo"
cd "$WORK/repo" || exit 1
git config user.name "$USER"; git config user.email "$EMAIL"
mkdir -p .github/workflows

# --- A-1: push trigger (ci.yml: on push, no filter) ---
cat > .github/workflows/ci.yml <<'YAML'
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: echo "hello from push-triggered CI"
YAML
git add . && git commit -qm "Add CI workflow on push" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
step "A-1 push creates a run automatically" wait_run ci.yml push 1
step "A-1 push run succeeds" bash -c "[ \"\$(run_conclusion ci.yml push)\" = success ]"
step "A-1 push run log has marker" bash -c "run_log_contains ci.yml push 'hello from push-triggered CI'"

# --- A-1: branch filter (main-only.yml) ---
cat > .github/workflows/main-only.yml <<'YAML'
name: Main only
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo "main-only ran"
YAML
git add . && git commit -qm "Add main-only workflow" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
step "main-only runs on main push" wait_run main-only.yml push 1
git checkout -qb feature/x
echo "feature work" > feature.txt && git add . && git commit -qm "Feature work" && git -c http.extraHeader="$AUTH_HEADER" push -q origin feature/x
sleep 8
step "main-only does NOT run on feature push" bash -c "
  curl -s '$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=main-only.yml' -H 'Authorization: Bearer $TOKEN' -o '$WORK/runs-mo.json'
  [ \"\$(jq -r '[.runs[] | select(.event == \"push\")] | length' '$WORK/runs-mo.json')\" = 1 ]"
step "ci.yml DOES run on feature push (no filter)" wait_run ci.yml push 3
git checkout -q main

# --- A-1: pull_request trigger (pr.yml) ---
cat > .github/workflows/pr.yml <<'YAML'
name: PR checks
on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo "pr-check ran"
YAML
git add . && git commit -qm "Add PR workflow" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
git checkout -qb feature/pr1
echo "pr change" > pr.txt && git add . && git commit -qm "PR change" && git -c http.extraHeader="$AUTH_HEADER" push -q origin feature/pr1
expect "open PR feature/pr1 -> main" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/pulls" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"base":"main","head":"feature/pr1","title":"Test PR"}'
step "A-1 PR open creates a pull_request run" wait_run pr.yml pull_request 1
step "A-1 PR run succeeds" bash -c "[ \"\$(run_conclusion pr.yml pull_request)\" = success ]"
echo "pr change 2" >> pr.txt && git add . && git commit -qm "PR change 2" && git -c http.extraHeader="$AUTH_HEADER" push -q origin feature/pr1
step "A-1 push to PR head creates 2nd pull_request run (synchronize)" wait_run pr.yml pull_request 2
git checkout -q main

# --- A-2: setup-python + cache + artifacts ---
cat > cache-key.txt <<'EOF'
cache-v1
EOF
cat > .github/workflows/py.yml <<'YAML'
name: Python CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: '3.12'
      - run: python3 --version
YAML
cat > .github/workflows/cache.yml <<'YAML'
name: Cache demo
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/cache@v4
        with:
          path: .cache-demo
          key: demo-${{ hashFiles('cache-key.txt') }}
      - run: |
          mkdir -p .cache-demo
          if [ -f .cache-demo/stamp.txt ]; then echo "CACHE RESTORED stamp: $(cat .cache-demo/stamp.txt)"; else echo "stamp-1" > .cache-demo/stamp.txt; echo "CACHE CREATED stamp"; fi
YAML
cat > .github/workflows/art.yml <<'YAML'
name: Artifacts demo
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          mkdir -p out
          echo "artifact-content-42" > out/result.txt
      - uses: actions/upload-artifact@v4
        with:
          name: build-output
          path: out/
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/download-artifact@v4
        with:
          name: build-output
          path: downloaded
      - run: cat downloaded/out/result.txt
YAML
git add . && git commit -qm "Add python/cache/artifacts workflows" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
step "A-2 setup-python run succeeds" bash -c "wait_run py.yml push 1 && [ \"\$(run_conclusion py.yml push)\" = success ]"
step "A-2 setup-python log shows version" bash -c "run_log_contains py.yml push 'actions/setup-python: using'"
step "A-2 cache 1st run succeeds (miss + save)" bash -c "wait_run cache.yml push 1 && [ \"\$(run_conclusion cache.yml push)\" = success ]"
step "A-2 cache 1st run created stamp" bash -c "run_log_contains cache.yml push 'CACHE CREATED stamp'"
step "A-2 artifacts run succeeds (upload + download across jobs)" bash -c "wait_run art.yml push 1 && [ \"\$(run_conclusion art.yml push)\" = success ]"
step "A-2 artifacts log shows content" bash -c "run_log_contains art.yml push 'artifact-content-42'"
ART_RUN_ID=$(curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=art.yml" -H "Authorization: Bearer $TOKEN" | jq -r '.runs[0].id')
expect "artifacts API lists build-output" 200 "$BASE/api/v1/repos/$USER/$REPO/actions/runs/$ART_RUN_ID/artifacts" -H "Authorization: Bearer $TOKEN"
step "artifacts API lists build-output" bash -c "jq -e '.artifacts[] | select(.name == \"build-output\")' '$WORK/resp.json' > /dev/null"
expect "artifact download is a tar.gz" 200 "$BASE/api/v1/repos/$USER/$REPO/actions/runs/$ART_RUN_ID/artifacts/build-output/download" -H "Authorization: Bearer $TOKEN"
step "artifact tar.gz contains result.txt" bash -c "tar -tzf '$WORK/resp.json' | grep -q 'out/result.txt'"

# 2nd push: cache must hit now
echo "second push" >> README.md && git add . && git commit -qm "Second push for cache hit" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
step "A-2 cache 2nd run succeeds" bash -c "wait_run cache.yml push 2 && [ \"\$(run_conclusion cache.yml push)\" = success ]"
step "A-2 cache 2nd run restores stamp (hit)" bash -c "run_log_contains cache.yml push 'CACHE RESTORED stamp: stamp-1'"

# --- A-1: web file create triggers push (plumbing path) ---
CI_BEFORE=$(count_runs ci.yml push)
expect "web create file WEBFILE.md" 201 -X POST "$BASE/api/v1/repos/$USER/$REPO/git/files" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"WEBFILE.md","content":"# web file\n","message":"Add WEBFILE via web","branch":"main","mode":"create"}'
step "A-1 web file create triggers a push run" bash -c "wait_run ci.yml push $((CI_BEFORE + 1))"
# Web create mendorong main dari server — clone lokal tertinggal; tarik
# dulu supaya push berikutnya tidak ditolak non-fast-forward.
step "pull --rebase after web create" bash -c "git -c http.extraHeader='$AUTH_HEADER' pull -q --rebase origin main"

# --- A-1 regression: manual dispatch still works ---
cat > .github/workflows/manual.yml <<'YAML'
name: Manual
on: workflow_dispatch
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo "manual dispatch ran"
YAML
git add . && git commit -qm "Add manual workflow" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
sleep 5
expect "manual dispatch" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/actions/workflows/manual.yml/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"ref":"main"}'
MANUAL_RUN_ID=$(jget "$WORK/resp.json" '.run.id')
step "manual dispatch run completes" bash -c "
  for i in \$(seq 1 30); do sleep 3
    curl -s '$BASE/api/v1/repos/$USER/$REPO/actions/runs/$MANUAL_RUN_ID' -H 'Authorization: Bearer $TOKEN' -o '$WORK/manual.json'
    [ \"\$(jq -r '.run.status' '$WORK/manual.json')\" = completed ] && break
  done
  [ \"\$(jq -r '.run.status' '$WORK/manual.json')\" = completed ] && [ \"\$(jq -r '.run.conclusion' '$WORK/manual.json')\" = success ]"

# --- A-2: unknown uses: still fails with a clear message ---
cat > .github/workflows/bad.yml <<'YAML'
name: Bad
on: [push, workflow_dispatch]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/labeler@v5
YAML
git add . && git commit -qm "Add bad workflow" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
sleep 5
expect "dispatch bad workflow" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/actions/workflows/bad.yml/dispatch" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"ref":"main"}'
BAD_RUN_ID=$(jget "$WORK/resp.json" '.run.id')
step "unknown action run fails" bash -c "
  for i in \$(seq 1 30); do sleep 3
    curl -s '$BASE/api/v1/repos/$USER/$REPO/actions/runs/$BAD_RUN_ID' -H 'Authorization: Bearer $TOKEN' -o '$WORK/bad.json'
    [ \"\$(jq -r '.run.status' '$WORK/bad.json')\" = completed ] && break
  done
  [ \"\$(jq -r '.run.conclusion' '$WORK/bad.json')\" = failure ]"
step "unknown action log names the action" bash -c "
  curl -s '$BASE/api/v1/repos/$USER/$REPO/actions/runs/$BAD_RUN_ID/logs' -H 'Authorization: Bearer $TOKEN' | grep -q 'unsupported action: actions/labeler@v5'"

echo
echo "== actions E2E: $PASS passed, $FAIL failed =="
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED STEPS:$FAILED_STEPS"
  echo "--- backend.log (tail):"; tail -n 30 "$WORK/backend.log" 2>/dev/null | sed 's/^/  /'
  echo "--- runner.log (tail):"; tail -n 30 "$WORK/runner.log" 2>/dev/null | sed 's/^/  /'
  exit 1
fi
exit 0
