#!/bin/bash
# SB Git — git-over-SSH end-to-end test (Tim SB Git Lanjutan, ronde 6, G-1).
# Starts the backend on HTTP 3001 + SSH 2222, then exercises real git
# clone/fetch/push over SSH with the real git CLI and throwaway ed25519
# + RSA keys: public-repo reads, private-repo auth, wrong-key / no-key /
# nonexistent-repo oracle behaviour, write-access denial, secret-scan
# hook over SSH, deploy keys (read-only + read-write), ssh -T greeting,
# and a shell-injection attempt. No mock data.
# Isolation: fresh throwaway database (`sbgit_ssh_e2e`, own role) and
# throwaway REPOS_DIR/RELEASES_DIR/SSH_HOST_KEY_PATH under /tmp — the
# seed/production database and data/repos are never touched. If port
# 3001 or 2222 is already in use, the script FAILS instead of killing
# the process that owns the port. Every step prints PASS/FAIL; the
# script exits non-zero if any step fails.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
HTTP_PORT="${E2E_HTTP_PORT:-3001}"
SSH_PORT="${E2E_SSH_PORT:-2222}"
BASE="http://127.0.0.1:$HTTP_PORT"
WORK="$(mktemp -d /tmp/sbgit-ssh-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>: succeeds iff the command exits 0.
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

# expect_git_fail <name> <pattern> <command...>: the command must exit
# non-zero AND its combined output must match <pattern> (case-insensitive).
# (Plain expect_fail + `| grep` is wrong: the pipeline's exit code is
# grep's, so a matched denial looks like success.)
expect_git_fail() {
  local name="$1"; local pattern="$2"; shift 2
  "$@" >"$WORK/last.out" 2>"$WORK/last.err"
  local code=$?
  if [ $code -eq 0 ]; then
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS\n  - $name (expected failure, got success)"
    echo "FAIL: $name (expected failure, got success)"
    echo "--- stdout:"; sed 's/^/    /' "$WORK/last.out" | head -10
    return
  fi
  if grep -qi "$pattern" "$WORK/last.out" "$WORK/last.err"; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS\n  - $name (failed but message did not match /$pattern/)"
    echo "FAIL: $name (failed but message did not match /$pattern/)"
    echo "--- stdout:"; sed 's/^/    /' "$WORK/last.out" | head -10
    echo "--- stderr:"; sed 's/^/    /' "$WORK/last.err" | head -10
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

jget() { jq -r "$2" "$1" 2>/dev/null; }

E2E_DB="sbgit_ssh_e2e"
E2E_ROLE="sbgit_ssh_test"
E2E_PW="ssh-e2e-$(date +%s)-$RANDOM"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-ssh-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-ssh-e2e-releases-XXXXXX)"

cleanup() {
  if [ -n "${BACKEND_PID:-}" ]; then kill "$BACKEND_PID" 2>/dev/null; wait "$BACKEND_PID" 2>/dev/null; fi
  su postgres -c "psql -q -c \"DROP DATABASE IF EXISTS \\\"$E2E_DB\\\"\" -c \"DROP ROLE IF EXISTS $E2E_ROLE\"" 2>/dev/null || true
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  [ -n "${E2E_RELEASES_DIR:-}" ] && rm -rf "$E2E_RELEASES_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }

for _port in $HTTP_PORT $SSH_PORT; do
  if ss -ltn 2>/dev/null | grep -q ":$_port "; then
    echo "FAIL: port $_port is already in use — stop whatever owns port $_port first, then re-run. This script never kills other processes."
    exit 1
  fi
done

# --- throwaway database (own role; never the seed/production DB) ---
su postgres -c "psql -q -v ON_ERROR_STOP=1 -c \"DROP DATABASE IF EXISTS \\\"$E2E_DB\\\"\" -c \"DROP ROLE IF EXISTS $E2E_ROLE\" -c \"CREATE ROLE $E2E_ROLE LOGIN PASSWORD '$E2E_PW'\" -c \"CREATE DATABASE \\\"$E2E_DB\\\" OWNER $E2E_ROLE\"" >"$WORK/createdb.out" 2>&1 \
  || { echo "FAIL: could not create isolated test database"; sed 's/^/  /' "$WORK/createdb.out" | head; exit 1; }
E2E_DATABASE_URL="postgres://$E2E_ROLE:$E2E_PW@127.0.0.1:5432/$E2E_DB"
echo "== isolated test database: $E2E_DB | REPOS_DIR: $E2E_REPOS_DIR | SSH: 127.0.0.1:$SSH_PORT =="

echo "== starting backend (PORT $HTTP_PORT, SSH_PORT $SSH_PORT, RATE_LIMIT_GLOBAL=10000) =="
# Throwaway JWT secret: this backend only ever signs throwaway test
# tokens (isolated DB), so a random per-run value is correct here.
TEST_JWT_SECRET="$(openssl rand -hex 32)"
PORT=$HTTP_PORT SSH_PORT=$SSH_PORT ADMIN_JWT_SECRET="$TEST_JWT_SECRET" DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  SSH_HOST_KEY_PATH="$WORK/host_key" RATE_LIMIT_GLOBAL=10000 \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"
step "SSH listening (log)" bash -c "grep -q 'SSH (git transport) listening on 0.0.0.0:$SSH_PORT' '$WORK/backend.log'"
step "ssh/info enabled" bash -c "curl -s '$BASE/api/v1/ssh/info' | jq -e '.enabled == true and .port == $SSH_PORT and (.host_key_fingerprint | startswith(\"SHA256:\"))' >/dev/null"
step "host key fingerprint matches ssh-keygen" bash -c "FP=\$(curl -s '$BASE/api/v1/ssh/info' | jq -r .host_key_fingerprint); [ \"\$FP\" = \"\$(ssh-keygen -lf '$WORK/host_key.pub' | awk '{print \$2}')\" ]"

# --- fixtures: alice (owner) + bob (stranger), repos pub (public) + priv (private) ---
SUFFIX="$(date +%s)"
ALICE="alice$SUFFIX"; BOB="bob$SUFFIX"
expect "signup alice" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ALICE\",\"email\":\"$ALICE@example.com\",\"password\":\"alice-password-123\"}"
ATOKEN=$(jget "$WORK/resp.json" .token)
expect "signup bob" 200 -X POST "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$BOB\",\"email\":\"$BOB@example.com\",\"password\":\"bob-password-123\"}"
BTOKEN=$(jget "$WORK/resp.json" .token)
[ -n "$ATOKEN" ] && [ "$ATOKEN" != "null" ] && [ -n "$BTOKEN" ] && [ "$BTOKEN" != "null" ] || { echo "FAIL: no tokens from signup"; exit 1; }
expect "alice creates public repo pub" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"pub","description":"public fixture","visibility":"public","init_readme":true}'
expect "alice creates private repo priv" 201 -X POST "$BASE/api/v1/repos" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"priv","description":"private fixture","visibility":"private","init_readme":true}'

# --- throwaway SSH keys (never real user keys) ---
ssh-keygen -t ed25519 -N "" -f "$WORK/alice-key" -q
ssh-keygen -t ed25519 -N "" -f "$WORK/bob-key" -q
ssh-keygen -t ed25519 -N "" -f "$WORK/stranger-key" -q
ssh-keygen -t rsa -b 2048 -N "" -f "$WORK/alice-rsa-key" -q
ALICE_PUB=$(cat "$WORK/alice-key.pub")
BOB_PUB=$(cat "$WORK/bob-key.pub")
ALICE_RSA_PUB=$(cat "$WORK/alice-rsa-key.pub")
expect "alice registers ed25519 key" 201 -X POST "$BASE/api/v1/settings/ssh-keys" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"alice-laptop\",\"key\":\"$ALICE_PUB\"}"
expect "alice registers rsa key" 201 -X POST "$BASE/api/v1/settings/ssh-keys" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"alice-rsa\",\"key\":\"$ALICE_RSA_PUB\"}"
expect "bob registers ed25519 key" 201 -X POST "$BASE/api/v1/settings/ssh-keys" \
  -H "Authorization: Bearer $BTOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"bob-laptop\",\"key\":\"$BOB_PUB\"}"

SSH_OPTS="-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$WORK/known_hosts -o BatchMode=yes -o ConnectTimeout=10"
git_ssh() { # git_ssh <keyfile> <git-args...>: GIT_SSH_COMMAND with that key.
  local key="$1"; shift
  GIT_SSH_COMMAND="ssh -i $key $SSH_OPTS" git "$@"
}
export -f git_ssh
export SSH_OPTS WORK
SSH_URL="ssh://git@127.0.0.1:$SSH_PORT"

# --- clone: public repo ---
step "clone pub via SSH (alice ed25519)" bash -c "rm -rf '$WORK/c1' && git_ssh '$WORK/alice-key' clone -q '$SSH_URL/$ALICE/pub.git' '$WORK/c1' && test -f '$WORK/c1/README.md'"
step "clone pub via SSH (bob key — public readable by any registered key)" bash -c "rm -rf '$WORK/c2' && git_ssh '$WORK/bob-key' clone -q '$SSH_URL/$ALICE/pub.git' '$WORK/c2' && test -f '$WORK/c2/README.md'"
step "clone pub via SSH (alice RSA key)" bash -c "rm -rf '$WORK/c3' && git_ssh '$WORK/alice-rsa-key' clone -q '$SSH_URL/$ALICE/pub.git' '$WORK/c3' && test -f '$WORK/c3/README.md'"
step "clone pub via SSH (scp-like syntax git@host:owner/repo.git)" bash -c "rm -rf '$WORK/c4' && GIT_SSH_COMMAND='ssh -i $WORK/alice-key $SSH_OPTS -p $SSH_PORT' git clone -q 'git@127.0.0.1:$ALICE/pub.git' '$WORK/c4' && test -f '$WORK/c4/README.md'"
expect_git_fail "clone pub via SSH (unregistered key) denied" "permission denied (publickey)" bash -c "rm -rf '$WORK/c5' && git_ssh '$WORK/stranger-key' clone '$SSH_URL/$ALICE/pub.git' '$WORK/c5'"
expect_git_fail "clone pub via SSH (no key) denied" "permission denied" bash -c "rm -rf '$WORK/c6' && GIT_SSH_COMMAND='ssh -o IdentityAgent=none -o IdentitiesOnly=yes -o IdentityFile=/dev/null $SSH_OPTS' git clone '$SSH_URL/$ALICE/pub.git' '$WORK/c6'"

# --- clone + push: private repo ---
step "clone priv via SSH (alice key)" bash -c "rm -rf '$WORK/p1' && git_ssh '$WORK/alice-key' clone -q '$SSH_URL/$ALICE/priv.git' '$WORK/p1' && test -f '$WORK/p1/README.md'"
step "push to priv via SSH (alice key)" bash -c "cd '$WORK/p1' && echo hello-ssh > hello.txt && git add hello.txt && git -c user.name=alice -c user.email=alice@example.com commit -qm 'hello via ssh' && git_ssh '$WORK/alice-key' push -q origin main"
step "pushed file visible in fresh clone" bash -c "rm -rf '$WORK/p2' && git_ssh '$WORK/alice-key' clone -q '$SSH_URL/$ALICE/priv.git' '$WORK/p2' && test \"\$(cat '$WORK/p2/hello.txt')\" = hello-ssh"
expect_git_fail "clone priv via SSH (bob key) denied — generic not-found, no leak" "repository '$ALICE/priv.git' not found" bash -c "rm -rf '$WORK/p3' && git_ssh '$WORK/bob-key' clone '$SSH_URL/$ALICE/priv.git' '$WORK/p3'"
expect_git_fail "clone priv via SSH (unregistered key) denied as publickey, not not-found" "permission denied (publickey)" bash -c "rm -rf '$WORK/p4' && git_ssh '$WORK/stranger-key' clone '$SSH_URL/$ALICE/priv.git' '$WORK/p4'"
# Oracle: nonexistent repo must fail EXACTLY like an unreadable private repo.
step "oracle: nonexistent repo message == private-denied message" bash -c "
  rm -rf '$WORK/p5'
  git_ssh '$WORK/bob-key' clone '$SSH_URL/$ALICE/priv.git' '$WORK/p5' 2>'$WORK/deny-priv.err' || true
  git_ssh '$WORK/alice-key' clone '$SSH_URL/$ALICE/nope.git' '$WORK/p5' 2>'$WORK/deny-nope.err' || true
  grep -o \"repository '[^']*' not found\" '$WORK/deny-priv.err' | sed \"s/$ALICE\\/priv/REPO/\" > '$WORK/m1'
  grep -o \"repository '[^']*' not found\" '$WORK/deny-nope.err' | sed \"s/$ALICE\\/nope/REPO/\" > '$WORK/m2'
  diff '$WORK/m1' '$WORK/m2' && grep -q 'not found' '$WORK/m1'"
expect_git_fail "push to pub via SSH (bob key — no Write) denied" "Write access" bash -c "cd '$WORK/c2' && echo x > bob.txt && git add bob.txt && git -c user.name=bob -c user.email=bob@example.com commit -qm 'bob tries' && git_ssh '$WORK/bob-key' push origin main"
expect_git_fail "push secret via SSH blocked by pre-receive hook" "Secret scanning blocked" bash -c "cd '$WORK/p1' && echo 'AKIAIOSFODNN7EXAMPLE' > secret.txt && git add secret.txt && git -c user.name=alice -c user.email=alice@example.com commit -qm 'oops secret' && git_ssh '$WORK/alice-key' push origin main"

# --- ssh -T greeting + injection ---
step "ssh -T greeting (alice key)" bash -c "ssh -i '$WORK/alice-key' $SSH_OPTS -p $SSH_PORT git@127.0.0.1 2>&1 | grep -q \"Hi $ALICE! You've successfully authenticated, but SB Git does not provide shell access.\""
expect_git_fail "ssh -T (unregistered key) denied" "permission denied (publickey)" bash -c "ssh -i '$WORK/stranger-key' $SSH_OPTS -p $SSH_PORT git@127.0.0.1"
step "shell injection via exec command rejected (no uid output)" bash -c "ssh -i '$WORK/alice-key' $SSH_OPTS -p $SSH_PORT git@127.0.0.1 \"git-upload-pack '$ALICE/pub.git'; id\" >'$WORK/inj.out' 2>&1; code=\$?; [ \$code -ne 0 ] && ! grep -q '^uid=' '$WORK/inj.out'"

# --- deploy keys ---
ssh-keygen -t ed25519 -N "" -f "$WORK/deploy-ro-key" -q
ssh-keygen -t ed25519 -N "" -f "$WORK/deploy-rw-key" -q
DEPLOY_RO_PUB=$(cat "$WORK/deploy-ro-key.pub")
DEPLOY_RW_PUB=$(cat "$WORK/deploy-rw-key.pub")
expect "alice adds read-only deploy key to pub" 200 -X POST "$BASE/api/v1/repos/$ALICE/pub/settings/deploy-keys" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"ci-ro\",\"key\":\"$DEPLOY_RO_PUB\",\"read_only\":true}"
expect "alice adds read-write deploy key to priv" 200 -X POST "$BASE/api/v1/repos/$ALICE/priv/settings/deploy-keys" \
  -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"ci-rw\",\"key\":\"$DEPLOY_RW_PUB\",\"read_only\":false}"
step "clone pub via SSH (read-only deploy key)" bash -c "rm -rf '$WORK/d1' && git_ssh '$WORK/deploy-ro-key' clone -q '$SSH_URL/$ALICE/pub.git' '$WORK/d1' && test -f '$WORK/d1/README.md'"
expect_git_fail "push via SSH (read-only deploy key) denied" "read-only" bash -c "cd '$WORK/d1' && echo d > d.txt && git add d.txt && git -c user.name=ci -c user.email=ci@example.com commit -qm 'ci tries' && git_ssh '$WORK/deploy-ro-key' push origin main"
expect_git_fail "clone priv via SSH (pub deploy key) denied — scoped to its own repo" "repository '$ALICE/priv.git' not found" bash -c "rm -rf '$WORK/d2' && git_ssh '$WORK/deploy-ro-key' clone '$SSH_URL/$ALICE/priv.git' '$WORK/d2'"
step "clone+push priv via SSH (read-write deploy key)" bash -c "rm -rf '$WORK/d3' && git_ssh '$WORK/deploy-rw-key' clone -q '$SSH_URL/$ALICE/priv.git' '$WORK/d3' && cd '$WORK/d3' && echo deploy-ok > deploy.txt && git add deploy.txt && git -c user.name=ci -c user.email=ci@example.com commit -qm 'deploy push' && git_ssh '$WORK/deploy-rw-key' push -q origin main"

# --- HTTPS regression (transport lama tetap jalan) ---
step "clone pub via HTTPS still works" bash -c "rm -rf '$WORK/h1' && git clone -q '$BASE/$ALICE/pub.git' '$WORK/h1' && test -f '$WORK/h1/README.md'"

echo
echo "== SSH E2E: $PASS passed, $FAIL failed =="
if [ "$FAIL" -ne 0 ]; then
  echo "FAILED STEPS:$FAILED_STEPS"
  echo "--- backend log (last 40 lines):"; tail -40 "$WORK/backend.log" | sed 's/^/    /'
  exit 1
fi
exit 0
