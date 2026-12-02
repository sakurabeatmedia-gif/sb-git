#!/bin/bash
# SB Git Actions parity E2E — A-4 (schedule), A-5 (release/issues/
# create), A-6 (setup-java/go, github-script, composite lokal, pesan
# action tak dikenal), A-7 (workflow_call). Tim SB Git Parity.
#
# Pola yang sama dengan test-e2e-actions.sh: backend HTTP 3001 +
# runner lokal, database + REPOS_DIR throwaway, curl + git CLI asli
# (tanpa mock). Scheduler dijalankan dengan interval 15 detik supaya
# dedupe per slot menit bisa dibuktikan dalam hitungan menit, bukan
# jam: dalam jendela 45 detik jumlah run schedule hanya boleh tumbuh
# maksimal 1 (satu slot baru) — tanpa dedupe, tiap tick 15 detik akan
# menambah satu run.
#
# Isolation: database `sbgit_actions_parity_e2e` + mktemp dirs; seed/
# database produksi dan data/repos tidak pernah disentuh. Butuh
# DATABASE_URL di environment (user DB butuh CREATEDB). Bila port
# 3001 sudah dipakai, skrip GAGAL (tidak pernah membunuh proses lain).
# Tiap langkah mencetak PASS/FAIL; keluar non-zero bila ada yang gagal.
set -u
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
WORK="$(mktemp -d /tmp/sbgit-actions-parity-e2e-XXXXXX)"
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
  # Pertahankan log untuk diagnosis (di luar WORK yang dihapus).
  mkdir -p /tmp/parity-e2e-logs
  [ -f "$WORK/backend.log" ] && cp "$WORK/backend.log" /tmp/parity-e2e-logs/backend.log
  [ -f "$WORK/runner.log" ] && cp "$WORK/runner.log" /tmp/parity-e2e-logs/runner.log
  [ -n "${BACKEND_PID:-}" ] && kill "$BACKEND_PID" 2>/dev/null
  [ -n "${RUNNER_PID:-}" ] && kill "$RUNNER_PID" 2>/dev/null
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

E2E_DB="sbgit_actions_parity_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-actions-parity-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-actions-parity-e2e-releases-XXXXXX)"
E2E_CACHE_DIR="$(mktemp -d /tmp/sbgit-actions-parity-e2e-cache-XXXXXX)"
E2E_ARTIFACTS_DIR="$(mktemp -d /tmp/sbgit-actions-parity-e2e-artifacts-XXXXXX)"
E2E_RUNNER_DIR="$(mktemp -d /tmp/sbgit-actions-parity-e2e-runner-XXXXXX)"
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
echo "== starting backend (PORT 3001) + runner (scheduler interval 15s) =="
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  RUNNER_TOKEN="actions-parity-e2e-runner-token" ALLOW_INSECURE_DEFAULTS=true PUBLIC_URL="http://127.0.0.1:3001" \
  RATE_LIMIT_GLOBAL=10000 ACTIONS_CACHE_DIR="$E2E_CACHE_DIR" ACTIONS_ARTIFACTS_DIR="$E2E_ARTIFACTS_DIR" \
  ACTIONS_SCHEDULER_INTERVAL_MS=15000 \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"
step "scheduler started" bash -c "grep -q 'actions-scheduler. started' '$WORK/backend.log'"
RUNNER_TOKEN="actions-parity-e2e-runner-token" RUNNER_POLL_MS=2000 RUNNER_WORK_DIR="$E2E_RUNNER_DIR" \
  REPOS_DIR="$E2E_REPOS_DIR" ACTIONS_CACHE_DIR="$E2E_CACHE_DIR" ACTIONS_ARTIFACTS_DIR="$E2E_ARTIFACTS_DIR" \
  PUBLIC_URL="http://127.0.0.1:3001" DATABASE_URL="$E2E_DATABASE_URL" ALLOW_INSECURE_DEFAULTS=true \
  node dist/runner.js >"$WORK/runner.log" 2>&1 &
RUNNER_PID=$!
sleep 2
step "runner polling" bash -c "grep -q 'polling' '$WORK/runner.log'"

# Toolchain yang ada di VM ini menentukan ekspektasi setup-java/go:
# VM dev tidak punya java/go -> step harus GAGAL dengan pesan jujur.
HAVE_JAVA=0; command -v java >/dev/null 2>&1 && HAVE_JAVA=1
HAVE_GO=0; command -v go >/dev/null 2>&1 && HAVE_GO=1
echo "== host toolchains: java=$HAVE_JAVA go=$HAVE_GO =="

SUFFIX="$(date +%s)"
USER="par$SUFFIX"
EMAIL="$USER@example.com"
PW="actions-parity-e2e-password-123"
REPO="actions-parity-e2e"
REPO2="actions-parity-e2e-shared"
export USER REPO

expect "signup" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$USER\",\"email\":\"$EMAIL\",\"password\":\"$PW\"}"
TOKEN=$(jget "$WORK/resp.json" '.token')
export TOKEN
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "FAIL: no token from signup"; exit 1; }
expect "create repo $REPO (init README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$REPO\",\"description\":\"Actions parity E2E repo\",\"visibility\":\"public\",\"init_readme\":true}"
expect "create PAT" 201 -X POST "$BASE/api/v1/auth/tokens" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"e2e","scopes":["repo"]}'
PAT=$(jget "$WORK/resp.json" '.token')
case "$PAT" in sbgit_pat_*) ;; *) echo "FAIL: PAT has wrong format"; exit 1;; esac
AUTH_HEADER="Authorization: Basic $(printf ':%s' "$PAT" | base64)"

# Secret TOKEN (dipakai workflow_call `secrets: inherit` + map form).
expect "create secret TOKEN" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/actions/secrets" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"TOKEN","value":"s3cr3t-test-value"}'

# --- Repo ke-2 untuk workflow_call lintas repo (server yang sama) ---
expect "create repo $REPO2 (init README)" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$REPO2\",\"description\":\"Shared reusable workflows\",\"visibility\":\"public\",\"init_readme\":true}"
step "clone repo2" git clone -q "$BASE/$USER/$REPO2.git" "$WORK/repo2"
cd "$WORK/repo2" || exit 1
git config user.name "$USER"; git config user.email "$EMAIL"
mkdir -p .github/workflows
cat > .github/workflows/shared.yml <<'YAML'
name: Shared reusable
on:
  workflow_call:
    inputs:
      who:
        required: true
        default: world
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "shared reusable says hello ${{ inputs.who }}"
YAML
git add . && git commit -qm "Add shared reusable workflow" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main
cd "$WORK" || exit 1

step "clone via HTTP" git clone -q "$BASE/$USER/$REPO.git" "$WORK/repo"
cd "$WORK/repo" || exit 1
git config user.name "$USER"; git config user.email "$EMAIL"
mkdir -p .github/workflows .github/actions/greet

# --- A-4: schedule (push dulu, dicek di akhir setelah menit berlalu) ---
cat > .github/workflows/sched.yml <<'YAML'
name: Scheduled
on:
  schedule:
    - cron: '* * * * *'
jobs:
  tick:
    runs-on: ubuntu-latest
    steps:
      - run: echo "schedule-tick-ran"
YAML
cat > .github/workflows/bad-cron.yml <<'YAML'
name: Bad cron
on:
  schedule:
    - cron: '99 * * * *'
jobs:
  tick:
    runs-on: ubuntu-latest
    steps:
      - run: echo "bad-cron-ran"
YAML

# --- A-5: release / issues / create ---
cat > .github/workflows/release.yml <<'YAML'
name: Release checks
on:
  release:
    types: [published]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo "release-check-ran"
YAML
cat > .github/workflows/issues.yml <<'YAML'
name: Issue checks
on:
  issues:
    types: [opened, closed, labeled]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo "issue-check-ran"
YAML
cat > .github/workflows/create.yml <<'YAML'
name: Create checks
on: create
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo "create-check-ran"
YAML

# --- A-7: reusable lokal + pemanggil ---
cat > .github/workflows/reusable.yml <<'YAML'
name: Reusable
on:
  workflow_call:
    inputs:
      who:
        required: true
        default: world
    secrets:
      TOKEN:
        required: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "reusable says hello ${{ inputs.who }}"
      - run: test -n "${{ secrets.TOKEN }}" && echo "secret-present"
YAML
cat > .github/workflows/reusable2.yml <<'YAML'
name: Reusable strict
on:
  workflow_call:
    inputs:
      who:
        required: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "strict hello ${{ inputs.who }}"
YAML
cat > .github/workflows/caller.yml <<'YAML'
name: Caller
on: push
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
    with:
      who: moon
    secrets: inherit
YAML
cat > .github/workflows/caller2.yml <<'YAML'
name: Caller map secrets
on: push
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
    with:
      who: star
    secrets:
      TOKEN: ${{ secrets.TOKEN }}
YAML
cat > .github/workflows/caller-bad.yml <<'YAML'
name: Caller missing required input
on: push
jobs:
  call:
    uses: ./.github/workflows/reusable2.yml
YAML
cat > .github/workflows/caller-remote.yml <<YAML
name: Caller remote same-server
on: push
jobs:
  call:
    uses: $USER/$REPO2/.github/workflows/shared.yml@main
    with:
      who: remote-moon
YAML

# --- A-6: setup-java/go, github-script, composite lokal, docker ---
cat > .github/workflows/java.yml <<'YAML'
name: Java CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-java@v4
        with:
          java-version: '17'
      - run: echo "java-step-ran"
YAML
cat > .github/workflows/go.yml <<'YAML'
name: Go CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-go@v5
        with:
          go-version: '1.21'
      - run: echo "go-step-ran"
YAML
cat > .github/workflows/script.yml <<'YAML'
name: Scripted
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/github-script@v7
        with:
          script: |
            core.info('script-marker-42 repo=' + github.context.repository)
            core.setOutput('answer', 42)
YAML
cat > .github/actions/greet/action.yml <<'YAML'
name: greet
description: Say hello (local composite)
inputs:
  who:
    default: world
runs:
  using: composite
  steps:
    - run: echo "greet-composite-hello ${{ inputs.who }}"
      shell: bash
    - run: echo "secret-check:[${{ secrets.TOKEN }}]"
      shell: bash
YAML
cat > .github/workflows/comp.yml <<'YAML'
name: Composite demo
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/greet
        with:
          who: moon
YAML
cat > .github/workflows/docker.yml <<'YAML'
name: Docker demo
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/build-push-action@v6
        with:
          context: .
YAML
git add . && git commit -qm "Add parity workflows (A-4/A-5/A-6/A-7)" && git -c http.extraHeader="$AUTH_HEADER" push -q origin main

# --- A-7: workflow_call lokal (inherit + map) + remote same-server ---
step "A-7 caller (inherit) run completes" bash -c "wait_run caller.yml push 1 && [ \"\$(run_conclusion caller.yml push)\" = success ]"
step "A-7 caller log has callee marker + input" bash -c "run_log_contains caller.yml push 'reusable says hello moon'"
step "A-7 caller log shows secret passed" bash -c "run_log_contains caller.yml push 'secret-present'"
step "A-7 caller2 (map secrets) run succeeds" bash -c "wait_run caller2.yml push 1 && [ \"\$(run_conclusion caller2.yml push)\" = success ]"
step "A-7 caller2 log has callee marker + input" bash -c "run_log_contains caller2.yml push 'reusable says hello star'"
step "A-7 caller-remote (same-server repo) run succeeds" bash -c "wait_run caller-remote.yml push 1 && [ \"\$(run_conclusion caller-remote.yml push)\" = success ]"
# Diagnostik bila gagal: dump log run caller-remote apa pun hasilnya.
REMOTE_RUN_ID=$(curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs?workflow=caller-remote.yml" -H "Authorization: Bearer $TOKEN" | jq -r '.runs[0].id // empty')
if [ -n "$REMOTE_RUN_ID" ]; then
  echo "--- caller-remote run $REMOTE_RUN_ID log:"
  curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs/$REMOTE_RUN_ID/logs" -H "Authorization: Bearer $TOKEN" | sed 's/^/    /' | head -30
  echo "--- caller-remote run status:"
  curl -s "$BASE/api/v1/repos/$USER/$REPO/actions/runs/$REMOTE_RUN_ID" -H "Authorization: Bearer $TOKEN" | jq -r '.run | "\(.status)/\(.conclusion // "?")"' | sed 's/^/    /'
fi
step "A-7 caller-remote log has marker" bash -c "run_log_contains caller-remote.yml push 'shared reusable says hello remote-moon'"
step "A-7 caller-bad (missing required input) fails" bash -c "wait_run caller-bad.yml push 1 && [ \"\$(run_conclusion caller-bad.yml push)\" = failure ]"
step "A-7 caller-bad log names the missing input" bash -c "run_log_contains caller-bad.yml push 'required input \"who\"'"

# --- A-6: setup-java / setup-go (adaptif terhadap host) ---
if [ "$HAVE_JAVA" = 1 ]; then
  step "A-6 setup-java run succeeds (JDK terpasang)" bash -c "wait_run java.yml push 1 && [ \"\$(run_conclusion java.yml push)\" = success ]"
  step "A-6 setup-java log shows JDK" bash -c "run_log_contains java.yml push 'actions/setup-java: using JDK'"
else
  step "A-6 setup-java fails honestly (no JDK)" bash -c "wait_run java.yml push 1 && [ \"\$(run_conclusion java.yml push)\" = failure ]"
  step "A-6 setup-java log says no JDK installed" bash -c "run_log_contains java.yml push 'no JDK installed on this runner'"
fi
if [ "$HAVE_GO" = 1 ]; then
  step "A-6 setup-go run succeeds (Go terpasang)" bash -c "wait_run go.yml push 1 && [ \"\$(run_conclusion go.yml push)\" = success ]"
  step "A-6 setup-go log shows Go" bash -c "run_log_contains go.yml push 'actions/setup-go: using Go'"
else
  step "A-6 setup-go fails honestly (no Go)" bash -c "wait_run go.yml push 1 && [ \"\$(run_conclusion go.yml push)\" = failure ]"
  step "A-6 setup-go log says no Go installed" bash -c "run_log_contains go.yml push 'no Go toolchain installed on this runner'"
fi
step "A-6 github-script run succeeds" bash -c "wait_run script.yml push 1 && [ \"\$(run_conclusion script.yml push)\" = success ]"
step "A-6 github-script log has marker + context" bash -c "run_log_contains script.yml push 'script-marker-42'"
step "A-6 composite local run succeeds" bash -c "wait_run comp.yml push 1 && [ \"\$(run_conclusion comp.yml push)\" = success ]"
step "A-6 composite log has input marker" bash -c "run_log_contains comp.yml push 'greet-composite-hello moon'"
step "A-6 composite cannot read caller secrets" bash -c "run_log_contains comp.yml push 'secret-check:\\[\\]'"
step "A-6 docker/build-push-action fails (out of scope)" bash -c "wait_run docker.yml push 1 && [ \"\$(run_conclusion docker.yml push)\" = failure ]"
step "A-6 docker log explains it is not downloaded" bash -c "run_log_contains docker.yml push 'NOT downloaded or executed'"

# --- A-5: create (branch + tag via API) ---
expect "A-5 create branch feature/created" 201 -X POST "$BASE/api/v1/repos/$USER/$REPO/git/branches" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"feature/created","from":"main"}'
step "A-5 branch create triggers a create run" bash -c "wait_run create.yml create 1"
step "A-5 branch create run succeeds" bash -c "[ \"\$(run_conclusion create.yml create)\" = success ]"
expect "A-5 create tag v9.9.9" 201 -X POST "$BASE/api/v1/repos/$USER/$REPO/git/tags" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"v9.9.9","ref":"main"}'
step "A-5 tag create triggers 2nd create run" bash -c "wait_run create.yml create 2"

# --- A-5: release (juga membuat tag -> create run ke-3) ---
expect "A-5 create release v1.0.0" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/releases" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"tag_name":"v1.0.0","name":"v1.0.0","body":"first release"}'
step "A-5 release triggers a release run" bash -c "wait_run release.yml release 1"
step "A-5 release run succeeds" bash -c "[ \"\$(run_conclusion release.yml release)\" = success ]"
step "A-5 release run log has marker" bash -c "run_log_contains release.yml release 'release-check-ran'"
step "A-5 release tag also triggers a create run (3rd)" bash -c "wait_run create.yml create 3"

# --- A-5: issues (open -> close -> label) ---
expect "A-5 create label bug" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/labels" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"bug","color":"d73a4a"}'
expect "A-5 open issue" 200 -X POST "$BASE/api/v1/repos/$USER/$REPO/issues" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"Test issue","body":"parity test"}'
ISSUE_N=$(jget "$WORK/resp.json" '.issue.number')
[ -n "$ISSUE_N" ] && [ "$ISSUE_N" != "null" ] || { echo "FAIL: no issue number"; exit 1; }
step "A-5 issue open triggers an issues run" bash -c "wait_run issues.yml issues 1"
step "A-5 issue open run succeeds" bash -c "[ \"\$(run_conclusion issues.yml issues)\" = success ]"
expect "A-5 close issue #$ISSUE_N" 200 -X PATCH "$BASE/api/v1/repos/$USER/$REPO/issues/$ISSUE_N" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"state":"closed"}'
step "A-5 issue close triggers 2nd issues run" bash -c "wait_run issues.yml issues 2"
expect "A-5 label issue #$ISSUE_N" 200 -X PATCH "$BASE/api/v1/repos/$USER/$REPO/issues/$ISSUE_N" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"labels":["bug"]}'
step "A-5 issue label triggers 3rd issues run" bash -c "wait_run issues.yml issues 3"

# --- A-4: schedule (dicek terakhir: menit sudah berlalu) ---
step "A-4 schedule creates runs" bash -c "wait_run sched.yml schedule 2 180"
step "A-4 schedule run succeeds" bash -c "[ \"\$(run_conclusion sched.yml schedule)\" = success ]"
step "A-4 schedule run log has marker" bash -c "run_log_contains sched.yml schedule 'schedule-tick-ran'"
SCHED_N1=$(count_runs sched.yml schedule)
sleep 45
SCHED_N2=$(count_runs sched.yml schedule)
step "A-4 no duplicate runs in one slot (dedupe: +$((SCHED_N2 - SCHED_N1)) in 45s)" bash -c "[ $((SCHED_N2 - SCHED_N1)) -le 1 ]"
step "A-4 invalid cron never creates a run" bash -c "[ \"\$(count_runs bad-cron.yml schedule)\" = 0 ]"
step "A-4 invalid cron logged with reason" bash -c "grep -q 'invalid cron skipped' '$WORK/backend.log'"
step "A-4 workflows API surfaces schedules" bash -c "
  curl -s '$BASE/api/v1/repos/$USER/$REPO/actions/workflows' -H 'Authorization: Bearer $TOKEN' -o '$WORK/wfs.json'
  jq -e '.workflows[] | select(.file == \"sched.yml\") | .schedules[0] == \"* * * * *\"' '$WORK/wfs.json' > /dev/null &&
  jq -e '.workflows[] | select(.file == \"bad-cron.yml\") | (.schedule_errors | length) == 1' '$WORK/wfs.json' > /dev/null"

echo
echo "== actions parity E2E: $PASS passed, $FAIL failed =="
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED STEPS:$FAILED_STEPS"
  echo "--- backend.log (tail):"; tail -n 30 "$WORK/backend.log" 2>/dev/null | sed 's/^/  /'
  echo "--- runner.log (tail):"; tail -n 30 "$WORK/runner.log" 2>/dev/null | sed 's/^/  /'
  exit 1
fi
exit 0
