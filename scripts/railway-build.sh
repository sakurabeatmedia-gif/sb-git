#!/usr/bin/env bash
# SB Git — Railway build script. No paid service involved.
# Railway runs this from the repo root. Build backend, then dashboard.
set -euo pipefail

# Railway's Nixpacks image ships Node 18, but SB Git needs Node >= 20
# (backend requires >= 20; dashboard's Vite 8 requires ^20.19 || >= 22.12).
# The pinned nixpkgs used by Nixpacks has no nodejs_22 package, so install
# the official Node 22.12.0 binary into /opt/node22 and use it for the build.
# The start script reuses /opt/node22 at runtime.
# (Same pattern as ForgeBase's scripts/railway-build.sh, which proved this.)
if [ -x /opt/node22/bin/node ]; then
  export PATH="/opt/node22/bin:$PATH"
elif ! node -e "process.exit(parseInt(process.versions.node.split('.')[0], 10) >= 22 ? 0 : 1)" 2>/dev/null; then
  echo "[railway-build] Installing Node.js 22.12.0 (system node is $(node -v 2>/dev/null || echo none)) ..."
  mkdir -p /opt/node22
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.gz -o /tmp/node22.tar.gz
  elif command -v wget >/dev/null 2>&1; then
    wget -qO /tmp/node22.tar.gz https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.gz
  else
    echo "[railway-build] ERROR: neither curl nor wget is available" >&2
    exit 1
  fi
  tar -xzf /tmp/node22.tar.gz -C /opt/node22 --strip-components=1
  rm -f /tmp/node22.tar.gz
  export PATH="/opt/node22/bin:$PATH"
fi
echo "[railway-build] node $(node -v) npm $(npm -v)"

# The backend shells out to the real `git` binary for everything git
# (smart HTTP via `git http-backend`, plumbing for commits/merges).
# Without it the service starts but no git operation works, so fail the
# build loudly here instead of shipping a broken service.
if ! command -v git >/dev/null 2>&1; then
  echo "[railway-build] git binary missing — trying apt-get install git ..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq git
  fi
  command -v git >/dev/null 2>&1 || { echo "[railway-build] ERROR: git binary is required at runtime and could not be installed" >&2; exit 1; }
fi
echo "[railway-build] git $(git --version)"

# The SSH transport generates its host key with `ssh-keygen`
# (backend/src/ssh.ts, ensureHostKey). Railway's Nixpacks image ships
# neither ssh-keygen nor openssh, so install the client package the
# same way as `git` above — otherwise the SSH server fails to start
# with "could not generate SSH host key (ssh-keygen failed)".
if ! command -v ssh-keygen >/dev/null 2>&1; then
  echo "[railway-build] ssh-keygen binary missing — trying apt-get install openssh-client ..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq openssh-client
  fi
  command -v ssh-keygen >/dev/null 2>&1 || { echo "[railway-build] ERROR: ssh-keygen binary is required at runtime (SSH host key generation) and could not be installed" >&2; exit 1; }
fi
echo "[railway-build] ssh-keygen $(command -v ssh-keygen)"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"
npm ci --include=dev
npm run build
cd "$ROOT/dashboard"
npm ci --include=dev
npm run build
echo "[railway-build] OK"
