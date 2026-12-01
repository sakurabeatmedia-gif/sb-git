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

# Railway terminates TLS and sets PORT itself. The backend serves the
# dashboard from dashboard/dist at / and answers /health for Railway.
exec node dist/index.js
