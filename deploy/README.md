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

### Git-over-SSH on Railway (TCP Proxy)

The SSH listener (`SSH_PORT`, default 2222) is **not** reachable on
the public HTTPS domain or on port 22. Railway exposes non-HTTP
services through a TCP Proxy — one per service, HTTP and TCP can run
side by side on the same service:

1. Railway dashboard → service sb-git → **Settings → Networking →
   TCP Proxy** → add a proxy, internal port **2222**. Railway assigns
   a proxy address, e.g. `xxx.proxy.rlwy.net:15140`.
2. Set service variables:
   - `SSH_HOST_KEY_PATH=/data/repos/.ssh/host_key` — host key lives
     inside the volume (`.ssh` does not clash with the
     `<owner>/<repo>.git` layout), so the fingerprint stays stable
     across redeploys. The default `data/ssh/host_key` is ephemeral.
   - `SSH_PUBLIC_HOST=xxx.proxy.rlwy.net` — the proxy hostname from
     step 1 (no scheme, no port).
   - `SSH_PUBLIC_PORT=15140` — the proxy port from step 1.
3. Redeploy. Verify: the log shows
   `[sbgit] SSH (git transport) listening on 0.0.0.0:2222 … — public
   ssh://git@xxx.proxy.rlwy.net:15140`, and
   `GET https://git.sbmedia.my.id/api/v1/ssh/info` returns
   `{"enabled":true,"port":2222,"public_host":"xxx.proxy.rlwy.net",
   "public_port":15140,"host_key_fingerprint":"SHA256:…","user":"git"}`.
   The dashboard then shows
   `ssh://git@xxx.proxy.rlwy.net:15140/<owner>/<repo>.git` as the SSH
   clone URL. Test a real clone with a registered key:
   `git clone ssh://git@xxx.proxy.rlwy.net:15140/<owner>/<repo>.git`.
4. Do NOT point a custom domain at SSH: a CNAME to the proxy hostname
   still leaves the Railway proxy port in the URL, and port 22/2222 on
   `git.sbmedia.my.id` is never the SSH listener.

When SSH is disabled (`SSH_ENABLED=false`) the dashboard hides the SSH
tab entirely and never offers a clone command that cannot work.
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
| `SSH_PORT` | no | SSH listener port, default 2222 |
| `SSH_ENABLED` | no | `false`/`0` disables only the SSH listener (HTTP keeps running) |
| `SSH_HOST_KEY_PATH` | no | host key file; default `data/ssh/host_key` (ephemeral). On Railway set `/data/repos/.ssh/host_key` so the fingerprint survives redeploys |
| `SSH_HOST_KEY` | no | PEM host key content (alternative pinning without a volume; written to `SSH_HOST_KEY_PATH` when the file does not exist) |
| `SSH_PUBLIC_HOST` | no | public SSH hostname (Railway TCP Proxy host, e.g. `xxx.proxy.rlwy.net`); empty = dashboard falls back to the page hostname |
| `SSH_PUBLIC_PORT` | no | public SSH port (Railway TCP Proxy port); `0`/empty = same as `SSH_PORT` |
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
- Git-over-SSH is implemented (round 6, G-1): clone/fetch/push with an
  SSH key from Settings → SSH keys (or a repo deploy key). On Railway
  it needs a TCP Proxy + `SSH_PUBLIC_HOST`/`SSH_PUBLIC_PORT` — see
  "Git-over-SSH on Railway (TCP Proxy)" above. When SSH is disabled
  the dashboard hides the SSH tab instead of showing a dead clone URL.
