# SB Git — API Contract (frozen for MVP build, 2026-12-02)

Name: **SB Git**. Never call it "demo" anywhere (code, docs, UI).
Stack (follow ForgeBase pattern in ~/workspace/forgebase): Node 20+ TypeScript + Fastify, Postgres 16, React 19 + Vite + hash routing, dashboard served by backend from dist/ at `/`.
Ports: backend HTTP 3001, optional HTTPS 3443 (TLS cert/key in data/tls/, self-signed for local test only; real deploy uses Caddy automatic HTTPS — see deploy/Caddyfile). Dashboard Vite dev 5174.
Env: backend/.env already exists (DATABASE_URL postgres://sbgit@..., ADMIN_JWT_SECRET >=32, REPOS_DIR=/home/hatch/workspace/sb-git/data/repos, PORT=3001). Admin seed ONLY via env SBGIT_ADMIN_EMAIL / SBGIT_ADMIN_PASSWORD — no default password, no placeholder secret.
Errors: JSON `{error:"..."}`; 400 client mistakes, 401 unauth, 403 forbidden, 404 unknown.

## Storage rules (non-negotiable)
- One bare repo per repository on disk: `data/repos/<owner>/<repo>.git` (`git init --bare`, default branch `main`).
- Wiki = second bare repo `<repo>.wiki.git`.
- NEVER reimplement git objects in SQL. Server-side git via real `git` plumbing only.
- Postgres = all non-git state only.

## Auth
- `POST /api/v1/auth/signup {username,email,password}` / `POST /api/v1/auth/login {email|username,password}` → `{token,user}`. bcrypt, JWT 7d (access, ForgeBase-style). `GET /api/v1/auth/me` (Bearer JWT).
- Personal access tokens: `POST /api/v1/auth/tokens {name}` → returns token ONCE, format `sbgit_pat_<32 hex>`; store only sha256 hash. `GET /api/v1/auth/tokens`, `DELETE /api/v1/auth/tokens/:id`.
- SSH keys: `GET/POST/DELETE /api/v1/settings/ssh-keys {title,key}` (stored, shown in Settings; SSH transport itself is v2 — return 501 for git-over-SSH with honest message, do not fake it).

## Git smart HTTP (PRIORITY #1)
- Clone URL: `http://127.0.0.1:3001/<owner>/<repo>.git` and `https://127.0.0.1:3443/<owner>/<repo>.git` (local self-signed test) — in production `https://git.sbmedia.my.id/<owner>/<repo>.git`.
- `GET/POST /:owner/:repo.git/info/refs?service=git-upload-pack|git-receive-pack`, `POST /:owner/:repo.git/git-upload-pack`, `POST /:owner/:repo.git/git-receive-pack` — proxy to real `git http-backend` CGI subprocess (GIT_PROJECT_ROOT=REPOS_DIR, GIT_HTTP_EXPORT_ALL=1). Public repo: read open, push requires auth. Private repo: read+push require auth. Push auth = HTTP Basic, password = PAT (username anything). Push requires Write/Admin role; respect branch protection (no force-push / no delete on protected branch).
- `GET /api/v1/repos/:owner/:repo/archive/:ref.zip` → `git archive` (also .tar.gz). `GET /api/v1/repos/:owner/:repo/raw/:ref/*path`.

## Repos (PRIORITY #2 — multi-repo)
- `POST /api/v1/repos {name,description,visibility:public|private,init_readme,gitignore,license}` (owner = authed user; name ^[a-z0-9._-]+$, max 100). Creates bare repo + optional initial commit via plumbing. Org repos: `POST /api/v1/orgs/:slug/repos` (org owner only; same init_readme/gitignore/license options) + `GET /api/v1/user/orgs` (orgs the user belongs to, with role) for the Owner picker in #/new.
- `GET /api/v1/repos?q=&sort=updated|stars|name&visibility=&owner=` list/search/sort. `GET /api/v1/repos/:owner/:repo` (counts: stars, forks, watchers, issues open, PRs open, default_branch, languages from extensions, license detected from LICENSE file content). `PATCH /api/v1/repos/:owner/:repo` (description, visibility, default_branch, topics). `DELETE` (owner/admin only, confirm by name).
- Star: `POST/DELETE /api/v1/repos/:owner/:repo/star`, `GET .../stargazers`. Watch: `POST/DELETE .../watch`, `GET .../watchers`. Fork: `POST .../fork {owner?}` → new bare repo (clone of source) + fork graph row + `forked_from`. `GET .../forks`.
- Browsing: `GET .../git/tree?ref=&path=` (each entry carries `last_commit {sha,message,author_name,date}` from one combined `git log --name-only` + per-entry fallback; `?recursive=1` lists all blobs for Go to file), `GET .../git/blob?ref=&path=` (text/base64 + size), `GET .../git/blame?ref=&path=`, `GET .../git/commits?ref=&path=&author=&limit=` (also `total` from `rev-list --count`), `GET .../git/commits/:sha` (diff), `GET .../git/compare/:base...:head`, `GET/POST/DELETE .../git/branches`, `GET/POST/DELETE .../git/tags` (delete tag: write access, confirm in UI).
- Web file edit: `POST .../git/files {path,content,message,branch,mode:create|update|delete}` → real commit via plumbing in temp clone, author = authed user.
- Settings (repo): collaborators `GET/POST/DELETE .../settings/collaborators {username,role:Read|Triage|Write|Maintain|Admin}`, branch protection `GET/POST/DELETE .../settings/branches/:name/protection {require_reviews,require_status_checks,block_force_push,block_deletion}`, webhooks `GET/POST/DELETE .../settings/webhooks {url,secret,events[]}` + `GET .../settings/webhooks/:id/deliveries` (POST JSON + X-Hub-Signature-256 on push/PR/issue events; delivery log rows), deploy keys `GET/POST/DELETE .../settings/deploy-keys`.

## Issues
`GET/POST /api/v1/repos/:o/:r/issues?state=open|closed|all&label=&assignee=&author=&q=&sort=`, `GET/PATCH /api/v1/repos/:o/:r/issues/:n` (title, body, state, close_reason), `POST .../issues/:n/comments {body}`, labels `GET/POST/PATCH/DELETE .../labels`, milestones `GET/POST/PATCH/DELETE .../milestones {title,due_on,description}` (progress computed). Auto-close: on PR merge, scan merged commit messages for `Fixes #n|Closes #n|Resolves #n` and close those issues.

## Pull requests
`GET/POST /api/v1/repos/:o/:r/pulls {base,head,title,body,draft}`, `GET .../pulls/:n` (diff 3-dot via merge-base, mergeable computed with `git merge-tree --write-tree` in scratch repo, commits, files), `POST .../pulls/:n/reviews {state:approve|request_changes|comment,body}`, `POST .../pulls/:n/comments {path,line,body}`, `POST .../pulls/:n/merge {method:merge|squash|rebase}` (real git; rebase replays; squash = one commit), `POST .../pulls/:n/close|reopen`, `POST .../pulls/:n/ready` (draft → ready for review, author only; draft PRs cannot be merged), `POST .../pulls/:n/resolve {files:{path:content}}` for simple conflicts, `POST .../pulls/:n/revert` (new PR with inverse commit — v1 may return the revert commit SHA via a new branch+PR).
- Templates: `GET /api/v1/repos/:o/:r/templates?kind=issue|pr` — reads `.github/ISSUE_TEMPLATE/*` (+ `config.yml` blank_issues_enabled) and `.github/PULL_REQUEST_TEMPLATE*` from the default branch; front matter (name/about/title/labels/assignees) is parsed and stripped from the body. Issue forms YAML (.yml) are listed with `is_form:true` and empty body (not yet rendered as a form).

## Actions (honest v1)
- Workflow files `.github/workflows/*.yml` read from repo tree; `GET .../actions/workflows`, `GET .../actions/runs`, `GET .../actions/runs/:id` (jobs/steps/logs), `POST .../actions/workflows/:name/dispatch {ref,inputs}`.
- Runner: `backend/runner.ts` (`npm run runner`) polls `GET /api/v1/actions/jobs/next` with `RUNNER_TOKEN`, checks out ref, runs steps in a work dir, streams logs `POST /api/v1/actions/jobs/:id/logs`, finishes `POST .../complete {conclusion}`. No cloud fleet claim anywhere. Secrets: `GET/POST/DELETE .../actions/secrets` (values never returned, AES-256-GCM with key from ADMIN_JWT_SECRET, masked in logs). Commit check status: `GET .../git/commits/:sha/checks` (from runs). Required status checks block merge when protection says so.

## Wiki / Releases / Projects / Search / Insights / Notifications / Explore / Profile
- Wiki: `GET/POST /api/v1/repos/:o/:r/wiki` (list pages from wiki bare repo), `GET .../wiki/:page`, `PUT .../wiki/:page {content,message}`, `DELETE .../wiki/:page`.
- Releases: `GET/POST .../releases {tag_name,name,body,draft,prerelease}` (tag created if missing), `POST .../releases/:id/assets` multipart (max 1000 assets/release, each <2 GiB), `GET .../releases/:id/assets/:aid/download`, `DELETE .../releases/:id/assets/:aid`.
- Projects: `GET/POST /api/v1/repos/:o/:r/projects {title}`, `GET/POST .../projects/:id/items {issue|pr|draft}`, `PATCH .../projects/:id/items/:item {status,column}`.
- Search: `GET /api/v1/search?q=&type=repos|issues|prs|code&repo=owner/name` — code search = ripgrep over shallow checkouts; TANPA `repo:` hasilnya global (semua repo yang bisa dilihat pemanggil, maks 50 repo/kueri, per file + baris yang cocok); DENGAN `repo:owner/name` hasilnya scoped ke repo itu.
- Reactions: `GET/POST/DELETE /api/v1/repos/:o/:r/reactions` — emoji GitHub (`+1 -1 laugh hooray confused heart rocket eyes`) pada issue / komentar issue / PR / komentar PR / diskusi / komentar diskusi; POST = toggle, satu pengguna maks. satu reaksi yang sama per subjek.
- Notifications: `GET /api/v1/notifications?unread=`, `PATCH /api/v1/notifications/:id {read:true}`, `POST /api/v1/notifications/read-all`. Created on: issue/PR assign, @mention, comment on subscribed thread, review requested, PR merged.
- Explore: `GET /api/v1/explore/trending` (star velocity last 7d, simple), `GET /api/v1/explore/topics`.
- Profile: `GET /api/v1/users/:username` (bio, repos, stars, followers, contribution counts from git log + DB events), `PATCH /api/v1/auth/me {bio,location,website,company}`, `POST/DELETE /api/v1/users/:username/follow`, `GET .../followers|following`. Pinned repos: `GET /api/v1/users/:username/pinned` and `pinned_repos` in the profile (max 6, pin order, `position` per repo); `POST/DELETE /api/v1/repos/:owner/:repo/pin` (owner only).
- Insights: `GET .../insights/pulse`, `.../insights/contributors`, `.../insights/commits`, `.../insights/frequency` (git log --numstat aggregations).
- Activity: `GET /api/v1/activity` (recent events for dashboard: pushes, issues, PRs).

## Dashboard (React 19 + Vite, hash routing, every page its own URL, no mock data)
Routes: `#/` Home (activity, my repos, my open issues/PRs), `#/repositories`, `#/new` (create repo), `#/:owner/:repo` Code + tabs `#/:owner/:repo/issues`, `.../pulls`, `.../actions`, `.../projects`, `.../wiki`, `.../security`, `.../insights`, `.../settings`, `#/:username` profile, `#/explore`, `#/notifications`, `#/settings` account (profile, PATs, SSH keys). Dark theme like GitHub (#0d1117 bg). Served by backend from dashboard/dist at `/`.

## Seed (one package)
- Owner user `sbmedia` (created by seed from env). Repo `sbmedia/forgebase`: import working tree ~/workspace/forgebase as initial commit on main (temp git init, commit, push via local path to the bare repo). Repo `sbmedia/sb-cloud`: README honest about status (built in parallel in another chat; this repo holds the Cloudflare research summary + starter structure) + copy of ~/workspace/research_notes/cloudflare-how-it-works-20261201-1935/report.md into docs/. Do NOT touch the real GitHub repos, Supabase Nara, or real user data.

## EXPANDED SCOPE (user 02:45 WIB: "Untuk fitur lain juga tambahkan yang penting dan berguna")
All Must-build items from ~/workspace/research_notes/github-how-it-works-20261201-1939/report.md, real (no mock), honest labels where a GitHub-scale feature is approximated. HTTPS git transport + multi-repo FIRST, then these — but do not report done until each item below works and is tested:
- Actions full: workflow YAML parse, run list/detail/logs, re-run (failed/all) + cancel, workflow_dispatch manual trigger with inputs, secrets AND variables (encrypted, masked in logs), environments basic (name + required reviewers + wait timer), status checks that REALLY block PR merge when failing (wire runs → commit status → merge gating). Runner: poll, checkout, run steps, stream logs.
- Projects: board + table views, custom fields basic, add issue/PR/draft, filter/sort.
- Discussions: categories (Announcements, Q&A, Ideas, General), post/comment, upvote, mark-as-answer (Q&A), convert discussion → issue.
- Gists: create/edit/fork/star/comment, revisions (gist = tiny bare repo), public/secret.
- Notifications full: inbox list, filter (is:unread/done, reason:, repo:), group by repo, Done/Save/Unsubscribe, mark read/unread, bulk triage, auto-subscribe on assign/author/comment/@mention/team-mention/state-change, auto-watch own repos.
- Search scoped with qualifiers: `repo:`, `org:`, `user:`, `language:`, `label:`, `author:`, `is:open|closed|merged`, `stars:>n` for repos/issues/PRs/code/users. Code search = ripgrep over shallow checkouts; global by default (all repos the caller can see), scoped when `repo:` is given.
- Organisations + Teams: create org, invite member (owner/member), teams (nested basic, visible/secret), team repos + permissions, org profile, org audit log (event table). Repo roles: Read/Triage/Write/Maintain/Admin (org repos) — enforce in git push + API.
- Branch protection: require PR reviews (count), require status checks, require conversation resolution, block force-push/delete, restrict pushers basic. CODEOWNERS basic: parse .github/CODEOWNERS, auto-assign reviewers by path.
- Webhooks: payload URL, content-type json, secret HMAC (X-Hub-Signature-256), event selection or send-everything, Active flag, ping endpoint, recent deliveries log + redelivery.
- Deploy keys, PAT fine-grained basic (scopes: repo read/write, issues, admin; expiry), import repo: `POST /api/v1/repos/import {url, name}` = git clone + push into new bare repo (public URL only; private source needs token in URL — never log it).
- Insights: Pulse, Contributors, Commits/week, Code frequency (+/- lines via git log --numstat), Traffic (views/clones from request log, 14d), Network/fork graph (commit DAG across forks), Community checklist (README/licence/CoC/contributing/templates presence).
- Security (honest): SECURITY.md rendering + private vulnerability reporting (private issue type visible only to maintainers), dependency graph from manifests (package.json, requirements.txt, go.mod, Cargo.toml, composer.json, Gemfile) + SBOM export (SPDX JSON), secret scanning on push: regex/entropy scan for common patterns (AWS keys, private keys, generic tokens) — block push with clear message; label it as local-pattern scanning, NOT GitHub's partner catalogue. Code scanning: plug OSS scanner hook point only if trivial; otherwise Security page states honestly what is/is not scanned.
- Repo Settings full: General (name/desc/website/topics/visibility/default branch/features on/off: Issues/Projects/Wiki/Discussions/Pages), Access, Branches, Webhooks, Secrets & variables, Actions (permissions, allowed actions), Pages basic (static site from a branch /docs, served at /pages/:owner/:repo/), Code security toggles (honest), Moderation (interaction limits basic).
- Account Settings: profile, emails (verified flag via token link — local outbox, no real SMTP needed), password change, 2FA basic (TOTP enroll/verify, backup codes), SSH keys + GPG keys (store + show fingerprint), Personal access tokens, Authorized applications (OAuth apps basic: create app, authorize flow — v1 may be client-id/secret + authorize page), Sessions list + revoke.
- REST API core for repos/issues/PRs (+ search, notifications) documented in docs/API.md — usable by CLI/tools.
- Dashboard must expose ALL of the above as real pages (hash routes), no dead buttons: every button calls a real endpoint or is absent with an honest note on that page.

## Ownership of files (avoid conflicts)
- Agent BACKEND-CORE owns: backend/package.json, tsconfig, src/env.ts, src/db.ts, src/git.ts, src/migrate.ts, src/index.ts (registers its own routes + a marked `// COLLAB ROUTES — appended by collab agent` block it must leave in place), src/routes/auth.ts (incl. 2FA TOTP + sessions + GPG keys + OAuth apps basic), src/routes/repos.ts (incl. import repo, Pages serving `/pages/:owner/:repo/`, secret scanning on push), src/routes/git.ts, backend/migrations/001_init.sql, backend/test-e2e.sh (core part), scripts/gen-local-cert.sh, deploy/Caddyfile, deploy/README.md, docs/API.md (REST reference, co-written with collab's endpoints).
- Agent COLLAB owns: src/routes/issues.ts, prs.ts, collab.ts (notifications/search/wiki/releases/projects/insights/settings), actions.ts, discussions.ts, gists.ts, orgs.ts, security.ts (SECURITY.md reporting, dependency graph, SBOM), src/runner.ts, backend/migrations/002_collab.sql, backend/test-e2e-collab.sh. It may ONLY append inside the marked block in src/index.ts, never rewrite it.
- Agent DASHBOARD owns: dashboard/ only + root README.md + docs/ (except this contract).
- All: `npm run build` must pass, `npm run dev`/`start` must work from README instructions. No word "demo" in any user-facing text.
