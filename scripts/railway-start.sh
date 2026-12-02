#!/usr/bin/env bash
# SB Git — Railway start script. Migration is idempotent, retry on boot.
set -euo pipefail

# Use the Node 22 installed by railway-build.sh into /opt/node22 when present
# (Railway's Nixpacks image only ships Node 18, too old for this backend).
if [ -x /opt/node22/bin/node ]; then
  export PATH="/opt/node22/bin:$PATH"
fi
echo "[railway-start] node $(node -v)"
command -v git >/dev/null 2>&1 || { echo "[railway-start] ERROR: git binary is required at runtime" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"

# Migrations are idempotent (IF NOT EXISTS). The backend itself also runs
# them on startup; doing it here first surfaces a bad DATABASE_URL early.
node dist/migrate.js || echo "[railway-start] WARNING: migration failed, continuing to start."

# First-admin seed: only when the seed credentials are set. Best-effort on
# purpose — the ForgeBase import inside the seed is skipped on Railway
# (its source tree is not part of this repo) and must never block startup.
# The seed is idempotent: re-running it reuses the existing admin + repos.
if [ -n "${SBGIT_ADMIN_EMAIL:-}" ] && [ -n "${SBGIT_ADMIN_PASSWORD:-}" ]; then
  SBGIT_ADMIN_EMAIL="$SBGIT_ADMIN_EMAIL" SBGIT_ADMIN_PASSWORD="$SBGIT_ADMIN_PASSWORD" npm run seed || echo "[railway-start] WARNING: seed failed, continuing to start."
fi

# Actions runner: the runner is a separate process that polls
# GET /api/v1/actions/jobs/next. Without it, workflow runs sit in
# `queued` forever (the backend only queues, it never executes).
# Run it in the background of this same container so no second Railway
# service is needed. It shares this script's env, so the token below is
# identical for backend and runner. If RUNNER_TOKEN is already set in
# Railway variables, that value is used as-is.
if [ -z "${RUNNER_TOKEN:-}" ]; then
  RUNNER_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  export RUNNER_TOKEN
  echo "[railway-start] RUNNER_TOKEN not set — generated an ephemeral one for this container (backend + runner share it)"
fi
if [ -f dist/runner.js ]; then
  echo "[railway-start] starting Actions runner in background (polls /api/v1/actions/jobs/next every 5s)"
  node dist/runner.js &
else
  echo "[railway-start] WARNING: dist/runner.js not found — Actions runner will not start."
fi

# Railway terminates TLS and sets PORT itself. The backend serves the
# dashboard from dashboard/dist at / and answers /health for Railway.
exec node dist/index.js
