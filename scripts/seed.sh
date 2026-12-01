#!/bin/sh
# Seed SB Git: create the sbmedia admin user and the two seed repos.
# Requires SBGIT_ADMIN_EMAIL and SBGIT_ADMIN_PASSWORD in the environment.
# No default password is used anywhere.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${SBGIT_ADMIN_EMAIL:-}" ] || [ -z "${SBGIT_ADMIN_PASSWORD:-}" ]; then
  echo "Usage: SBGIT_ADMIN_EMAIL=you@example.com SBGIT_ADMIN_PASSWORD='a-strong-password' ./scripts/seed.sh" >&2
  exit 1
fi
cd "$ROOT/backend"
npm run seed
