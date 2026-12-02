# SB Git

SB Git is a self-hosted git hosting platform — accounts, repositories with
real git transport, issues, pull requests, Actions, Projects, Wiki,
Discussions, Gists, organisations, search and notifications. It is built to
work like GitHub, on your own server, with no paid services.

## Stack

- **Backend:** Node 20+ TypeScript + Fastify, Postgres 16, real `git`
  plumbing only (one bare repo per repository on disk, a second bare repo
  per wiki). No git objects are reimplemented in SQL.
- **Dashboard:** React 19 + Vite + Tailwind, hash routing (every page has
  its own URL, e.g. `#/owner/repo/issues`), dark theme like GitHub
  (`#0d1117` background, `#161b22` panels, `#58a6ff` accent). The backend
  serves `dashboard/dist` at `/`.
- **Runner:** a local Actions runner (`backend/runner.ts`) that polls for
  jobs, checks out the ref, runs steps and streams logs. There is no cloud
  runner fleet.

Ports: backend HTTP **3001** (optional HTTPS 3443, local self-signed cert
only for testing), dashboard Vite dev **5174**.

## Run locally

### 1. Backend

```bash
cd backend
cp .env.example .env   # if starting fresh; .env already exists in this repo
npm install
npm run build
npm run migrate        # applies backend/migrations/*.sql
npm run seed           # creates the owner user and seed repositories
npm start              # serves API on :3001 and the dashboard at /
```

Admin seed is **only** via environment variables — there is no default
password and no placeholder secret:

```bash
SBGIT_ADMIN_EMAIL=you@example.com SBGIT_ADMIN_PASSWORD='<strong password>' npm run seed
```

Start the Actions runner in a second terminal:

```bash
cd backend
npm run runner
```

### 2. Dashboard (development)

```bash
cd dashboard
npm install
npm run dev    # http://127.0.0.1:5174 — /api is proxied to :3001
```

For production the backend serves the built dashboard (`npm run build`
in `dashboard/`), so no separate dashboard process is needed.

### 3. Seed data

The seed creates owner user `sbmedia` and:

- `sbmedia/forgebase` — the ForgeBase working tree as the initial commit
  on `main`.
- `sbmedia/sb-cloud` — README about its status plus the Cloudflare
  research summary in `docs/`.

## Clone / push via HTTPS

```bash
# Clone a public repository (no auth needed for read)
git clone http://127.0.0.1:3001/sbmedia/forgebase.git

# Push: HTTP Basic auth, any username, password = a personal access token
# (create one in the dashboard: Settings → Personal access tokens)
git clone http://127.0.0.1:3001/<owner>/<repo>.git
cd <repo>
git push origin main
```

Private repositories require authentication for read and push. Pushes
respect your role (Read/Triage/Write/Maintain/Admin) and branch
protection (no force-push / no delete on protected branches).

Download a snapshot of any ref as a ZIP:

```
GET /api/v1/repos/<owner>/<repo>/archive/<ref>.zip
```

Git-over-SSH is implemented (round 6, G-1): clone/fetch/push with
`git@host:owner/repo.git` (or `ssh://git@host:PORT/owner/repo.git`
when the server's SSH port is not 22), authenticating with an SSH key
stored in Settings → SSH keys (or a repo deploy key). The SSH server
listens on `SSH_PORT` (default 2222); `GET /api/v1/ssh/info` reports
whether it is up, its port, its public host/port, and its host-key
fingerprint. Public repos are readable by any registered key; private
repos answer "not found" to keys without read access, exactly like the
HTTPS transport.

On Railway the SSH listener is **not** reachable on the public HTTPS
domain (`git.sbmedia.my.id`) or on port 22 — expose it with a Railway
TCP Proxy (service Settings → Networking → TCP Proxy, internal port
2222) and publish the proxy address with `SSH_PUBLIC_HOST` (proxy
hostname, e.g. `xxx.proxy.rlwy.net`) and `SSH_PUBLIC_PORT` (proxy
port). The dashboard then shows
`ssh://git@<proxy-host>:<proxy-port>/owner/repo.git`. Pin the host key
across redeploys with `SSH_HOST_KEY_PATH` pointing inside the volume,
e.g. `/data/repos/.ssh/host_key` (the default `data/ssh/host_key` is
ephemeral and a new key is generated on every redeploy, so clients see
a host-key-changed warning). The build script installs `ssh-keygen`
(`openssh-client`) automatically — Railway's Nixpacks image does not
ship it. Do not use a custom domain for SSH: Railway TCP Proxy ports
cannot be reached through a custom domain's port 22/2222.

## Features and status

| Area | Status |
|---|---|
| Auth (signup/login, JWT 7d), PATs (`sbgit_pat_…`), SSH/GPG keys, 2FA TOTP, sessions, OAuth apps | Implemented per `docs/API-CONTRACT.md` |
| Repositories (create/import/fork/star/watch, visibility, topics, README/.gitignore/license init) | Implemented |
| Git smart HTTP clone/push, file browsing, blame, history, commits, compare, branches, tags, web file edit, ZIP archive | Implemented |
| Issues (labels, assignees, milestones, comments, close/reopen) | Implemented |
| Pull requests (compare, reviews, line comments, merge/squash/rebase, mergeability, conflict resolve, revert) | Implemented |
| Actions (workflow list, runs, logs, re-run/cancel, dispatch, secrets & variables, environments, status checks gating merge) | Implemented |
| Projects (board + table, add issue/PR/draft, move status) | Implemented |
| Wiki (separate wiki git repo, create/edit pages) | Implemented |
| Discussions (categories, upvote, mark-as-answer, convert to issue) | Implemented |
| Gists (create/fork/star/comment, public/secret, revisions) | Implemented |
| Releases (tags, assets up to 1000 per release) | Implemented |
| Search (`repo:`, `org:`, `user:`, `language:`, `label:`, `author:`, `is:`, `stars:>n`; code search is ripgrep over the named repo only) | Implemented |
| Notifications (inbox, filters, mark read/unread, Done/Save/Unsubscribe) | Implemented |
| Organisations + teams, members, audit log | Implemented |
| Security (SECURITY.md, private vulnerability reports, dependency graph + SBOM export, local-pattern secret scanning on push) | Implemented — labelled honestly as local-pattern scanning, not a partner catalogue |
| Insights (Pulse, Contributors, Commits/week, Code frequency, Traffic from the request log, Network, Community checklist) | Implemented |
| Repo settings (General, Access, Branches protection, Webhooks + ping/deliveries, Secrets & variables, Actions, Pages) | Implemented |
| Pages (static site from a branch/`/docs`, served at `/pages/:owner/:repo/`) | Implemented |

Honest limits (stated in the UI where they apply):

- No cloud runner fleet — one local runner.
- Code search is scoped to the repo(s) you name; there is no global index.
- Secret scanning is local regex/entropy patterns, not GitHub's partner catalogue.
- No code-scanning engine is bundled; the Security page says so.

The full endpoint reference is `docs/API-CONTRACT.md` (frozen contract)
and `docs/API.md` (REST reference).

## Deploy plan (Railway / Caddy, no bank card)

Railway trial needs no bank card (free trial credit). The general shape:

1. Push this repo to GitHub.
2. On Railway, create a project from the repo with two services:
   - **Postgres** (Railway Postgres addon) — set `DATABASE_URL` from it.
   - **Backend** (Node service, repo root) — `railway.json` at the repo
     root already wires the build (`scripts/railway-build.sh`: Node
     22.12.0 + git, then dashboard + backend builds) and the start
     (`scripts/railway-start.sh`: migrations, best-effort seed, then the
     backend; healthcheck `GET /health`). Set `PORT` (Railway sets it),
     `ADMIN_JWT_SECRET` (≥32 random characters, generate with
     `openssl rand -hex 32`), `REPOS_DIR` (a persistent volume mounted
     at e.g. `/data/repos`), `PUBLIC_URL` (the public domain), and
     `SBGIT_ADMIN_EMAIL` / `SBGIT_ADMIN_PASSWORD` for the first seed run.
     For SSH: set `SSH_HOST_KEY_PATH=/data/repos/.ssh/host_key` (host key
     persists on the volume), then add a TCP Proxy (service Settings →
     Networking → TCP Proxy, internal port 2222) and set
     `SSH_PUBLIC_HOST` / `SSH_PUBLIC_PORT` to the proxy hostname/port
     Railway gives you — see "Git-over-SSH" above.
     Add a Volume mounted at the `REPOS_DIR` path — without it, bare
     repos are lost on redeploy. Auto-deploy does not reliably trigger
     for new commits (same as ForgeBase); trigger redeploys manually
     from the Railway dashboard if needed.
3. The backend serves the dashboard from `dashboard/dist`, so a single
   service is enough. Build command: `npm install && npm run build`
   in `backend/` after building the dashboard (`cd dashboard && npm
   install && npm run build`).
4. Point your domain (e.g. `git.sbmedia.my.id`) at the Railway service
   and let Railway/Caddy terminate TLS — the app itself only needs plain
   HTTP behind the proxy. For a VPS instead of Railway: put Caddy in
   front of the backend on :3001 with automatic HTTPS (`deploy/Caddyfile`
   in this repo).

Do not commit real secrets. `backend/.env` is local-only and must never
be pushed.

## Reporting problems

- **Bugs and feature requests:** open an issue in this repository's
  issue tracker (on the SB Git instance that hosts it).
- **Security problems:** do not open a public issue. Submit a private
  vulnerability report from the repository's **Security** tab instead —
  see `SECURITY.md`.
- **Honest limits (what SB Git does not do):** no cloud runner fleet
  (one local runner), code search is scoped to the repo(s) you name,
  secret scanning is local patterns only, no code-scanning engine is
  bundled. These limits are also stated in the UI where they apply.
  (Git-over-SSH used to be on this list; it is implemented since
  round 6 — see "Git-over-SSH" above. The SSH listener defaults to
  port 2222; on Railway expose it with a TCP Proxy and set
  `SSH_PUBLIC_HOST`/`SSH_PUBLIC_PORT`, and pin the host key across
  deploys with `SSH_HOST_KEY_PATH` inside the volume — never with
  `SSH_PORT=22`, which is not reachable on Railway.)
