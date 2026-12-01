# SB Git — deployment guide

SB Git is a self-hosted Git platform: Node.js 20+ + TypeScript + Fastify
backend, PostgreSQL 16, and bare git repositories on local disk
(`REPOS_DIR`). No paid service is required to run it.

## What lives where

| Piece | Location |
|---|---|
| Backend | `backend/` (listens on HTTP 3001, optional local HTTPS 3443) |
| Dashboard | `dashboard/dist/` (built by the dashboard agent, served by the backend at `/`) |
| Git data | `data/repos/<owner>/<repo>.git` (one bare repo per repository) |
| TLS (local test only) | `data/tls/cert.pem` + `key.pem` (self-signed, git-ignored) |

## VPS with Caddy (recommended)

Prerequisites on the server: Node.js 20+, PostgreSQL 16, git, Caddy.

```bash
# 1. Database
sudo -u postgres psql -c "CREATE USER sbgit WITH PASSWORD '<strong-password>';"
sudo -u postgres psql -c "CREATE DATABASE sbgit OWNER sbgit;"

# 2. Backend
cd sb-git/backend
cp .env.example .env   # set DATABASE_URL, ADMIN_JWT_SECRET (>=32 random chars), REPOS_DIR
npm install
npm run build
npm start              # http://127.0.0.1:3001

# 3. Seed (first admin + seed repos)
SBGIT_ADMIN_EMAIL=you@example.com SBGIT_ADMIN_PASSWORD='<strong-password>' ../scripts/seed.sh

# 4. Dashboard
cd ../dashboard && npm install && npm run build   # served automatically by the backend

# 5. Caddy (automatic HTTPS for git.sbmedia.my.id)
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Point DNS `git.sbmedia.my.id` at the server first; Caddy obtains the
certificate automatically on first request.

### systemd service (example)

```ini
# /etc/systemd/system/sbgit.service
[Unit]
Description=SB Git backend
After=network.target postgresql.service

[Service]
Type=simple
User=sbgit
WorkingDirectory=/opt/sb-git/backend
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
EnvironmentFile=/opt/sb-git/backend/.env

[Install]
WantedBy=multi-user.target
```

## Persistent storage

Git repositories live on local disk under `REPOS_DIR`
(default `data/repos`). On any host where the disk is ephemeral
(free-tier containers), mount persistent storage there:

- **Railway** — add a Volume to the service and mount it at the repos
  path, then set `REPOS_DIR` to that mount. Railway trial needs no
  bank card. Set `DATABASE_URL` (add a PostgreSQL service),
  `ADMIN_JWT_SECRET`, `SBGIT_ADMIN_EMAIL`, `SBGIT_ADMIN_PASSWORD`.
  Deploy is wired in `railway.json` at the repo root: build runs
  `scripts/railway-build.sh` (installs Node 22.12.0 — Railway's image
  only ships Node 18 — plus `git`, then builds the dashboard and the
  backend) and start runs `scripts/railway-start.sh` (migrations, then
  best-effort seed, then the backend; healthcheck is `GET /health`).
  Create the Railway project from the GitHub repo, add a Postgres
  service, add a Volume mounted at the `REPOS_DIR` path, set the env
  vars above, and deploy. Auto-deploy does NOT reliably trigger for new
  commits on Railway (same as ForgeBase) — check the deployment status
  in the Railway dashboard and trigger a redeploy manually if needed.
  Railway gives the service a `*.up.railway.app` domain first; point
  `git.sbmedia.my.id` at it only after the live site is verified.
- **Render** — attach a persistent disk and mount it at the repos
  path; free services cannot attach disks, so use a paid instance for
  real data.
- **VPS** — the disk is yours; `REPOS_DIR` persists across restarts.
  Back it up with `pg_dump` for the database plus a plain copy (or
  `rsync`) of `data/repos`.

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://sbgit:<password>@localhost:5432/sbgit` |
| `ADMIN_JWT_SECRET` | yes | >= 32 random characters; the backend refuses to start with a placeholder or short secret |
| `REPOS_DIR` | no | default `data/repos` under the repo root |
| `PORT` | no | default 3001 |
| `HTTPS_PORT` | no | default 3443 (only when TLS cert/key are present) |
| `TLS_CERT` / `TLS_KEY` | no | paths to cert/key; defaults to `data/tls/cert.pem` + `key.pem` when present |
| `PUBLIC_URL` | no | public base URL, used for clone URLs in API responses |
| `RATE_LIMIT_GLOBAL` | no | requests/min/IP, default 300 |
| `RATE_LIMIT_AUTH` | no | requests/min/IP on auth routes, default 100 |
| `SBGIT_ADMIN_EMAIL` / `SBGIT_ADMIN_PASSWORD` | seed only | first admin; no default password exists |

## Security notes

- Change `ADMIN_JWT_SECRET` and the PostgreSQL password before any
  production use. Never commit a real `.env`.
- Pushes are authenticated with personal access tokens
  (`sbgit_pat_...`, sha256-hashed in the database) and blocked by the
  pre-receive hook when they introduce secrets (local-pattern
  scanning) or violate branch protection.
- Git-over-SSH is not implemented in v1; the API answers 501-style
  honest errors for it instead of faking a login.
