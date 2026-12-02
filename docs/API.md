# SB Git — REST API reference

Base URL (local): `http://127.0.0.1:3001` (HTTPS `https://127.0.0.1:3443`
when a local TLS cert exists; production `https://git.sbmedia.my.id`).

Errors are always JSON `{error: "<message>"}`: `400` client mistake,
`401` unauthenticated, `403` forbidden, `404` unknown.

Auth for API routes: `Authorization: Bearer <JWT>` (from signup/login)
or `Authorization: Bearer <personal access token>`. Git smart-HTTP uses
HTTP Basic with the PAT as the password (see "Git transport" below).

Clone URL shape: `http://127.0.0.1:3001/<owner>/<repo>.git`
(HTTPS on 3443 with a self-signed cert for local tests).

---

## Auth — `src/routes/auth.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `POST /api/v1/auth/signup` | `{username, email, password}` (password ≥ 8). → `{token, user}` | — |
| `POST /api/v1/auth/login` | `{email\|username, password}`. With 2FA on: → `{mfa_required: true, mfa_token}` | — |
| `POST /api/v1/auth/mfa/challenge` | `{mfa_token, code}` (TOTP or one backup code). → `{token, user}` | — |
| `GET /api/v1/auth/me` | Current user | Bearer |
| `PATCH /api/v1/auth/me` | `{bio, location, website, company}` | Bearer |
| `POST /api/v1/auth/change-password` | `{current_password, new_password}`. Revokes all sessions. | Bearer |
| `POST /api/v1/auth/tokens` | `{name, scopes?: ["repo"\|"issues"\|"admin"], expires_at?}` → token returned **once**, format `sbgit_pat_<32 hex>`; only the sha256 hash is stored | Bearer |
| `GET /api/v1/auth/tokens` | List tokens (never the token value) | Bearer |
| `DELETE /api/v1/auth/tokens/:id` | Revoke a token | Bearer |
| `GET /api/v1/settings/ssh-keys` | List SSH keys | Bearer |
| `POST /api/v1/settings/ssh-keys` | `{title, key}` → stored with OpenSSH `SHA256:` fingerprint. Keys authenticate git-over-SSH (`git@host:owner/repo.git`, `SSH_PORT` default 2222). | Bearer |
| `DELETE /api/v1/settings/ssh-keys/:id` | | Bearer |
| `GET /api/v1/settings/gpg-keys` | List GPG keys with fingerprints | Bearer |
| `POST /api/v1/settings/gpg-keys` | `{key}` (armored PGP public key). Fingerprint is read with `gpg --show-keys` when possible, otherwise a `SHA256:` digest of the key text. | Bearer |
| `DELETE /api/v1/settings/gpg-keys/:id` | | Bearer |
| `POST /api/v1/auth/2fa/enroll` | → `{secret, otpauth_url}` (TOTP, type the secret into an authenticator app) | Bearer |
| `POST /api/v1/auth/2fa/verify` | `{code}` → enables 2FA, returns 10 backup codes **once** | Bearer |
| `POST /api/v1/auth/2fa/disable` | `{password}` or `{code}` | Bearer |
| `GET /api/v1/auth/sessions` | List sessions (user agent, IP, expiry, revoked) | Bearer |
| `DELETE /api/v1/auth/sessions/:id` | Revoke a session (its JWT stops working) | Bearer |
| `GET /api/v1/settings/oauth-apps` | List OAuth apps (client_secret never returned) | Bearer |
| `POST /api/v1/settings/oauth-apps` | `{name, redirect_uri}` → `{app: {..., client_secret}}` shown **once** | Bearer |
| `DELETE /api/v1/settings/oauth-apps/:id` | | Bearer |
| `GET /api/v1/oauth/authorize?client_id&redirect_uri&state` | HTML authorize page (requires a signed-in user) | Bearer |
| `POST /api/v1/oauth/authorize` | Form post from the authorize page → redirects to `redirect_uri?code=...&state=...` | Bearer |
| `POST /api/v1/oauth/token` | `{client_id, client_secret, code, redirect_uri, grant_type: "authorization_code"}` → `{access_token, token_type: "Bearer", expires_in: 604800}` | — |
| `GET /api/v1/auth/google/url`, `GET /api/v1/auth/github/url` (+ callbacks) | `501` — Google/GitHub OAuth is not configured on this instance; login is never faked | — |

JWTs last 7 days and carry a session id; revoking the session
invalidates the token.

---

## Repositories — `src/routes/repos.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `POST /api/v1/repos` | `{name, description?, website?, visibility: public\|private, init_readme?, gitignore?: Node\|Python\|Go\|Java\|Rust\|Generic, license?: MIT\|Apache-2.0}` → creates the bare repo + optional initial commit | Bearer |
| `GET /api/v1/repos?q=&sort=updated\|stars\|name&visibility=&owner=&limit=&offset=` | List/search/sort. Private repos are hidden from anyone without access. | optional |
| `GET /api/v1/repos/:owner/:repo` | Detail + counts (stars, forks, watchers, open issues/PRs), languages from file extensions, `starred`, `watched`, `pinned` (for the viewer) | optional |
| `PATCH /api/v1/repos/:owner/:repo` | `{description, website, visibility, default_branch, topics}` (owner only; default_branch must exist) | Bearer |
| `DELETE /api/v1/repos/:owner/:repo` | `{name}` — confirm by repo name (owner only). Deletes the bare repo from disk and all DB rows. | Bearer |
| `POST /api/v1/repos/import` | `{url, name?, visibility?, description?}` — `git clone --mirror` of a public URL into a new bare repo. The URL may carry a token for a private source; it is never logged (errors show a redacted form). Private/loopback hosts are rejected. | Bearer |
| `POST /api/v1/repos/:owner/:repo/star` | Star | Bearer |
| `DELETE /api/v1/repos/:owner/:repo/star` | Unstar | Bearer |
| `POST /api/v1/repos/:owner/:repo/pin` | Pin the repo to the owner's profile (owner only, max 6, idempotent). Returns `{ok, pinned, position}` | Bearer |
| `DELETE /api/v1/repos/:owner/:repo/pin` | Unpin (owner only, idempotent) | Bearer |
| `GET /api/v1/users/:username/pinned` | Pinned repos in pin order, each with `position` (max 6). Private pins are hidden from other viewers | optional |
| `GET /api/v1/repos/:owner/:repo/stargazers` | | optional |
| `POST /api/v1/repos/:owner/:repo/watch` | `{level?: all\|participating\|ignore\|releases}` | Bearer |
| `DELETE /api/v1/repos/:owner/:repo/watch` | Unwatch | Bearer |
| `GET /api/v1/repos/:owner/:repo/watchers` | | optional |
| `POST /api/v1/repos/:owner/:repo/fork` | `{owner?}` (v1: only into your own account) → new bare repo cloned from the source + fork-graph row | Bearer |
| `GET /api/v1/repos/:owner/:repo/forks` | | optional |

### Git browsing

| Method & path | Notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/git/tree?ref=&path=` | Tree entries at a branch/tag/commit (default: default branch) | read |
| `GET /api/v1/repos/:owner/:repo/git/blob?ref=&path=` | `{content, encoding: utf8\|base64, is_binary, size}` | read |
| `GET /api/v1/repos/:owner/:repo/git/blame?ref=&path=` | Per-line `{line, sha, author, date, content}` | read |
| `GET /api/v1/repos/:owner/:repo/git/commits?ref=&path=&author=&limit=` | Commit list | read |
| `GET /api/v1/repos/:owner/:repo/git/commits/:sha` | Commit + full diff + stat | read |
| `GET /api/v1/repos/:owner/:repo/git/compare/:base...:head` | 3-dot compare via merge-base: `{merge_base, ahead, behind, diff, files[]}` | read |
| `GET /api/v1/repos/:owner/:repo/git/branches` | | read |
| `POST /api/v1/repos/:owner/:repo/git/branches` | `{name, from?}` (Write+) | Bearer |
| `DELETE /api/v1/repos/:owner/:repo/git/branches/:name` | Not the default branch (Write+) | Bearer |
| `GET /api/v1/repos/:owner/:repo/git/tags` | | read |
| `POST /api/v1/repos/:owner/:repo/git/tags` | `{name, ref?, message?}` — `message` makes an annotated tag (Write+) | Bearer |
| `POST /api/v1/repos/:owner/:repo/git/files` | `{path, content?, message?, branch?, mode: create\|update\|delete}` — real commit via git plumbing in a temp index, author = the signed-in user | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/git/files/upload` | Web multi-file upload: `multipart/form-data`, `files` parts carry the relative path as filename, `message?`, `branch?`, `dir?` — one commit for all files (all-or-nothing). **Limits (enforced identically client + server, `MAX_UPLOAD_FILES`/`MAX_UPLOAD_BYTES` in `repos.ts`): max 100 files AND max 50 MB total per upload.** Stricter than GitHub web upload (100 files, 25 MB *per file*, no total cap — GitHub docs, "Adding a file to a repository"): a folder totalling over 50 MB must be split into several uploads or pushed via git CLI, even when every file is under GitHub's per-file limit. Raising the 50 MB total is a server-capacity decision (multipart body is parsed as one raw Buffer) and is intentionally not raised here. | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/archive/:ref.zip` | `git archive` ZIP download | read |
| `GET /api/v1/repos/:owner/:repo/archive/:ref.tar.gz` | `git archive` tarball download | read |
| `GET /api/v1/repos/:owner/:repo/raw/:ref/*path` | Raw file content at a ref | read |

### Pages

| Method & path | Notes | Auth |
|---|---|---|
| `GET /pages/:owner/:repo/*` | Serves a static site from the `gh-pages` branch, or from `/docs` on the default branch. `404` with a plain-text explanation when neither exists. | read (public repos open) |

---

## Git transport — `src/routes/git.ts`

Smart HTTP via a real `git http-backend` subprocess
(`GIT_PROJECT_ROOT=REPOS_DIR`, `GIT_HTTP_EXPORT_ALL=1`):

| Method & path | Notes |
|---|---|
| `GET /:owner/:repo.git/info/refs?service=git-upload-pack\|git-receive-pack` | Ref advertisement |
| `POST /:owner/:repo.git/git-upload-pack` | Clone/fetch |
| `POST /:owner/:repo.git/git-receive-pack` | Push |
| `GET /:owner/:repo.git/HEAD` | Default branch pointer |
| `POST /:owner/:repo.git/info/lfs/objects/batch` | Git LFS Batch API (upload/download/verify, transfer `basic`) — lihat `docs/lfs.md` |
| `PUT /:owner/:repo.git/info/lfs/objects/:oid` | Git LFS object upload (raw bytes, SHA-256 harus sama dengan `:oid`) |
| `GET /:owner/:repo.git/info/lfs/objects/:oid` | Git LFS object download |
| `GET /:owner/:repo.git/info/lfs/locks`, `POST …/locks`, `POST …/locks/:id/unlock`, `POST …/locks/verify` | Git LFS Lock API |
| `GET /api/v1/repos/:owner/:repo/git/commits/:sha/verification` | Status tanda tangan GPG satu commit (`verified`/`unverified`/`unsigned`) — lihat `docs/verified-commits.md` |
| `GET /api/v1/repos/:owner/:repo/git/commits/verification?ref=&author=&path=&limit=` | Status tanda tangan GPG batch (maks 50 commit, untuk daftar commit) |

Auth is HTTP Basic: password = personal access token, username is
ignored (a PAT may also be supplied as the username). Public repos
allow unauthenticated reads; pushes always require auth + Write/Admin
role. Private repos require auth for read and write.

Push-time enforcement lives in the shared server-side `pre-receive`
hook (`src/git-hook.ts`, installed at `data/hooks/pre-receive` and
selected with caller config `core.hooksPath` — this VM's git wrapper
quarantines hooks stored inside a repo, so the hook lives outside the
repos):

- **Branch protection** — reads `branch_protections` (created by the
  collab migration `002_collab.sql`); when the table is absent the
  check is skipped. Blocks force-pushes and deletions on protected
  branches.
- **Secret scanning** — scans incoming commits (diff + messages) for
  common secret shapes: AWS access keys, private-key headers, GitHub
  / SB Git tokens, Slack tokens, generic `api_key`/`password`
  assignments. A match blocks the push with a clear message. This is
  **local-pattern scanning**, not GitHub's partner catalogue.

Example:

```bash
git clone http://127.0.0.1:3001/sbmedia/forgebase.git
git -c credential.helper= push origin main   # prompts for PAT as password
```

---

## Users / profile / explore — `src/routes/users.ts`

| Method & path | Notes | Auth |
|---|---|---|
| `GET /api/v1/users/:username` | Profile: user, owned repos, starred repos, `pinned_repos` (real pins from the `pins` table, in pin order, max 6), follower/following counts, `contributions` from real git history (`git log --author=<email>` over the user's own repos, by day) + issues/PRs opened | optional |
| `POST /api/v1/users/:username/follow` | Follow a user | Bearer |
| `DELETE /api/v1/users/:username/follow` | Unfollow | Bearer |
| `GET /api/v1/users/:username/followers` | | optional |
| `GET /api/v1/users/:username/following` | | optional |
| `GET /api/v1/explore/trending?limit=` | Public repos ordered by stars gained in the last 7 days (`stars_last_7d`) | optional |
| `GET /api/v1/explore/topics` | Topic → repo count, from real repo topics | optional |
| `GET /api/v1/settings/emails` | Account email(s); `verified: false` and `verification: "not_configured"` — no SMTP server is configured on this instance, so verification is reported honestly instead of faked | Bearer |
| `GET /api/v1/orgs` | List organisations (from the collab `orgs` table; honestly `[]` if the table is not present yet) | optional |

---

## Health

| Method & path | Notes |
|---|---|
| `GET /health` | `{ok, service, version, db}` — no auth |

---

<!-- COLLAB API — appended by collab agent -->
<!-- The collab agent documents here: issues, pull requests, actions,
     discussions, gists, organisations + teams, notifications, search,
     wiki, releases, projects, insights, repo settings (collaborators,
     branch protection, webhooks, deploy keys, secrets & variables),
     security (vulnerability reporting, dependency graph, SBOM). -->

## Issues — `src/routes/issues.ts`

Roles: `Read < Triage < Write < Maintain < Admin` (repo owner = Admin).
Opening issues and commenting is open to any signed-in user who can
read a public repo; closing/editing needs Triage+.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/issues?state=open\|closed\|all&label=&assignee=&author=&q=&sort=created\|updated` | List + filter; each issue carries its labels, assignee, comment count | read |
| `POST /api/v1/repos/:owner/:repo/issues` | `{title, body?, assignee?, milestone_id?, labels?: [name]}` → auto-subscribes author, notifies assignee + `@mentions` | Bearer |
| `GET /api/v1/repos/:owner/:repo/issues/:n` | Issue + comments | read |
| `PATCH /api/v1/repos/:owner/:repo/issues/:n` | `{title?, body?, state?: open\|closed, close_reason?: completed\|not_planned\|duplicate, assignee?, milestone_id?, labels?}` | Bearer (Triage+) |
| `POST /api/v1/repos/:owner/:repo/issues/:n/comments` | `{body}` — notifies author, assignee, previous commenters + `@mentions` | Bearer |
| `GET /api/v1/repos/:owner/:repo/issues/:n/comments` | | read |
| `GET /api/v1/repos/:owner/:repo/labels` | | read |
| `POST /api/v1/repos/:owner/:repo/labels` | `{name, color: 6-digit hex, description?}` | Bearer (Triage+) |
| `PATCH /api/v1/repos/:owner/:repo/labels/:id` | | Bearer (Triage+) |
| `DELETE /api/v1/repos/:owner/:repo/labels/:id` | | Bearer (Triage+) |
| `GET /api/v1/repos/:owner/:repo/milestones` | Each milestone: `total/open/closed/progress` (computed) | read |
| `POST /api/v1/repos/:owner/:repo/milestones` | `{title, description?, due_on?}` | Bearer (Triage+) |
| `PATCH /api/v1/repos/:owner/:repo/milestones/:id` | `{title?, description?, due_on?, state?: open\|closed}` | Bearer (Triage+) |
| `DELETE /api/v1/repos/:owner/:repo/milestones/:id` | | Bearer (Triage+) |

Auto-close: when a PR merges, commit messages (PR body + merged
commits) are scanned for `Fixes #n` / `Closes #n` / `Resolves #n` and
those issues are closed with `close_reason: completed`.

## Pull requests — `src/routes/prs.ts`

All merges are real git in a temp clone, pushed to the bare repo:
`merge` = `--no-ff` merge commit, `squash` = one commit,
`rebase` = replay head commits onto base, then fast-forward.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/pulls?state=open\|closed\|merged\|all&author=` | | read |
| `POST /api/v1/repos/:owner/:repo/pulls` | `{base, head, title, body?, draft?, head_repo?}` — `head` may be a branch (`feature`), `user:branch`, or a branch plus `head_repo: "owner/repo"` for a cross-fork PR (head repo must be a fork of this repo; `pull.head` returns `user:branch` for forks, `pull.head_repo` the fork's `owner/repo`). CODEOWNERS owners of changed paths are auto-notified for review | Bearer |
| `GET /api/v1/repos/:owner/:repo/pulls/:n` | `{pull, diff: {merge_base, head_sha, files[], commits[], diff}, merge_blockers[], comments[]}` — diff is 3-dot via merge-base; `mergeable` is computed with `git merge-tree --write-tree` in a scratch clone. For cross-fork PRs the fork head is fetched into the scratch clone as `forkhead/<branch>`; fork objects only enter the upstream bare repo through the merge push | read |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/reviews` | `{state: approve\|request_changes\|comment, body?}` | Bearer |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/comments` | `{path?, line?, body}` — line comments | Bearer |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/comments/:id/resolve` | `{resolved?: boolean}` (default true) — resolve/reopen a PR conversation; allowed for the comment author, the PR author, or Write+. Unresolved comments block merging when the base branch requires conversation resolution | Bearer |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/merge` | `{method: merge\|squash\|rebase, message?}` — blocked (409) when the branch protection requires reviews/status checks/conversation resolution that are not met, or when there are conflicts; merges auto-close referenced issues. Cross-fork merges fetch the fork head and merge/squash/rebase it into base | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/close` | | Bearer (Triage+) |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/reopen` | | Bearer (Triage+) |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/resolve` | `{files: {path: content}, message?}` — writes resolved files, commits and pushes to the head branch. Same-repo PRs only: cross-fork PRs return 400 (push the fix to the fork instead) | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/pulls/:n/revert` | Creates branch `revert-<n>` with the inverse commit + a new PR | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/pulls/:n/codeowners` | Owners (from `.github/CODEOWNERS` on the head ref) for the PR's changed files | read |

Branch-protection gating (`merge_blockers`): required approval count
(latest review per reviewer), `request_changes` blocks, required
status checks (latest run for the head commit must be
`completed`/`success`), and — when `require_conversation_resolution`
is set — any PR comment with `resolved=false` blocks merging until it
is resolved via `POST .../comments/:id/resolve`.

`restrict_pushers` (list of usernames, or `team:<slug>` /
`<org>/<slug>` for org teams) is enforced by the pre-receive hook
(`src/git-hook.ts`) on direct pushes to the protected branch: the repo
owner and org owners are always allowed (GitHub default — admins are
exempt), PR merges are not direct pushes and stay governed by the merge
gates above. Pusher identity comes from `REMOTE_USER`, set by the HTTP
git transport; the SSH transport does not forward the pusher identity
yet, so an SSH push to a restricted branch is rejected as
unattributable (push over HTTPS instead).

## Actions — `src/routes/actions.ts` + `src/runner.ts`

Workflows are read from `.github/workflows/*.yml` in the repo tree and
parsed by a small subset parser (`src/workflow-parse.ts`: `name`, `on`
events + `workflow_dispatch` inputs, `jobs`, `runs-on`, `steps` with
`name/run/uses/with/if/env`). Full YAML is not claimed.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/actions/workflows?ref=` | Parsed workflows from the tree | read |
| `GET /api/v1/repos/:owner/:repo/actions/workflows/:name?ref=` | Workflow + raw file content | read |
| `GET /api/v1/repos/:owner/:repo/actions/runs?status=&workflow=&limit=` | | read |
| `GET /api/v1/repos/:owner/:repo/actions/runs/:id` | Run + jobs + streamed logs | read |
| `GET /api/v1/repos/:owner/:repo/actions/runs/:id/artifacts` | Artifacts uploaded by the run (name, files, size) | read |
| `GET /api/v1/repos/:owner/:repo/actions/runs/:id/artifacts/:name/download` | Artifact as `.tar.gz` | read |
| `POST /api/v1/repos/:owner/:repo/actions/workflows/:name/dispatch` | `{ref?, inputs?, environment?}` — requires a `workflow_dispatch` trigger; required inputs validated | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/actions/runs/:id/rerun` | `{failed_only?}` — re-queues jobs of a completed/cancelled run | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/actions/runs/:id/cancel` | | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/actions/runs/:id/approve` | Approves a run waiting on an environment's required reviewers | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/git/commits/:sha/checks` | `{state: none\|pending\|success\|failure, checks[]}` from runs for that commit | read |
| `GET /api/v1/repos/:owner/:repo/actions/secrets` | Names only — values are AES-256-GCM encrypted and **never returned** | Bearer (Maintain+) |
| `POST /api/v1/repos/:owner/:repo/actions/secrets` | `{name, value}` (stored encrypted) | Bearer (Maintain+) |
| `DELETE /api/v1/repos/:owner/:repo/actions/secrets/:name` | | Bearer (Maintain+) |
| `GET/POST/DELETE /api/v1/repos/:owner/:repo/actions/variables[/:name]` | Variables are not secrets: values are returned | Bearer (Maintain+) |
| `GET/POST/DELETE /api/v1/repos/:owner/:repo/actions/environments[/:name]` | `{name, required_reviewers?: [username], wait_timer_seconds?}` | Bearer (Maintain+) |
| `GET /api/v1/actions/jobs/next` | Runner queue. Header `X-Runner-Token: <RUNNER_TOKEN>`. Returns the oldest claimable job (environment approvals + wait timer enforced) or `{job: null}`; when no runner is configured it returns `{job: null, runner_configured: false}` | Runner token |
| `POST /api/v1/actions/jobs/:id/logs` | `{lines?: string[]}` — appended to the job log; secret values are masked server-side | Runner token |
| `POST /api/v1/actions/jobs/:id/complete` | `{conclusion: success\|failure\|cancelled\|skipped}` — completes the run when all jobs finish | Runner token |

Runner: `RUNNER_TOKEN=<same value as backend> npm run runner`
(`src/runner.ts`). Polls `jobs/next`, clones the ref into a work dir,
runs steps, streams logs, completes the job. Workflows run
automatically on `push` and `pull_request` (opened / synchronize /
reopened) — via the `post-receive` hook for git pushes and explicit
triggers for web file commits/uploads, PR open/reopen/merge and
conflict resolution — honouring each workflow's `on:` branches /
branches-ignore / paths / paths-ignore / types filters; manual
dispatch still works. A run is never created twice for the same
(workflow, head SHA, event). Supported steps: `run:` (bash) and the
built-ins `actions/checkout` (already checked out),
`actions/setup-node` (system node; a requested `node-version` that is
not installed is logged honestly and the system node is used),
`actions/setup-python` (system python3, or `pythonX.Y` when that
binary exists), `actions/cache` (local tarball cache keyed by `key`,
exact hit or `restore-keys` prefix, saved at job end),
`actions/upload-artifact` (stored per run, listed + downloadable from
the run page) and `actions/download-artifact` (same-run artifacts
only). Any other `uses:` fails the step with a clear message — the
GitHub Actions catalogue is **not** claimed. `${{ inputs.x }}`,
`${{ vars.X }}`, `${{ secrets.X }}`, `${{ runner.os }}` and
`${{ hashFiles('pattern') }}` are interpolated; secret values are
masked in logs.

## Notifications + Search — `src/routes/collab.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/notifications?unread=true\|false&reason=&repo=owner/name&saved=true&group=repo` | Inbox; `group=repo` groups by repository | Bearer |
| `PATCH /api/v1/notifications/:id` | `{read?: bool, done?: bool, saved?: bool}` | Bearer |
| `POST /api/v1/notifications/read-all` | `{repo?}` | Bearer |
| `POST /api/v1/notifications/triage` | `{ids: [uuid], action: read\|unread\|save\|unsave\|done}` — bulk triage | Bearer |
| `POST /api/v1/notifications/unsubscribe` | `{repo: "owner/name"}` — stops notifications for that repo | Bearer |
| `GET /api/v1/notifications/subscriptions` | | Bearer |
| `GET /api/v1/search?q=&type=repos\|issues\|prs\|code\|users&repo=owner/name` | Qualifiers: `repo:`, `org:`, `user:`, `language:`, `label:`, `author:`, `is:open\|closed\|merged`, `stars:>n` / `stars:<n`. Code search requires `repo:` and runs ripgrep over a checkout of **that repo only** — global code search is not claimed. | optional |

Notifications are created on: assignment, `@mention`, comments on a
subscribed thread, review requests, PR merge. Users auto-subscribe on
assign/author/comment/`@mention`.

## Wiki — `src/routes/wiki.ts`

Wiki = second bare repo `<repo>.wiki.git`, created on first write.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/wiki` | Page list | read |
| `GET /api/v1/repos/:owner/:repo/wiki/:page` | `{page, content}` (Markdown) | read |
| `PUT /api/v1/repos/:owner/:repo/wiki/:page` | `{content, message?}` — real git commit, author = signed-in user | Bearer (Write+) |
| `DELETE /api/v1/repos/:owner/:repo/wiki/:page` | | Bearer (Write+) |

## Releases — `src/routes/releases.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/releases` | With asset counts | read |
| `POST /api/v1/repos/:owner/:repo/releases` | `{tag_name, name?, body?, draft?, prerelease?, target_commitish?}` — creates the tag if missing | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/releases/:id` | Release + assets | read |
| `PATCH /api/v1/repos/:owner/:repo/releases/:id` | `{name?, body?, draft?, prerelease?}` | Bearer (Write+) |
| `DELETE /api/v1/repos/:owner/:repo/releases/:id` | Deletes DB row + asset files | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/releases/:id/assets` | File upload: `multipart/form-data` (file field) **or** `application/octet-stream` with `?filename=` / `X-Filename`. Max 1000 assets/release, each < 2 GiB. Stored under `data/releases/<release-id>/`. | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/releases/:id/assets/:aid/download` | File download | read |
| `DELETE /api/v1/repos/:owner/:repo/releases/:id/assets/:aid` | | Bearer (Write+) |

## Projects — `src/routes/projects.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/projects` | | read |
| `POST /api/v1/repos/:owner/:repo/projects` | `{title, description?}` — creates a default `Status` field (Todo / In Progress / Done) | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/projects/:id?view=board\|table&status=&sort=` | Board view groups items by status; table view is a flat list | read |
| `POST /api/v1/repos/:owner/:repo/projects/:id/items` | `{type: issue\|pr\|draft, number?, title?, status?}` | Bearer (Write+) |
| `PATCH /api/v1/repos/:owner/:repo/projects/:id/items/:item` | `{status? (or column?), title?, field_values?, position?}` | Bearer (Write+) |
| `DELETE /api/v1/repos/:owner/:repo/projects/:id/items/:item` | | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/projects/:id/fields` | `{name, type: text\|number\|date\|single_select, options?}` — custom fields | Bearer (Write+) |
| `DELETE /api/v1/repos/:owner/:repo/projects/:id` | | Bearer (Write+) |

## Insights — `src/routes/insights.ts`

All aggregations are computed from real data (git log / DB rows /
request log). Traffic is counted from this server's own request log.

| Method & path | Notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/insights/pulse` | Last 7 days: issues opened/closed, PRs opened/merged, commits, active authors | read |
| `GET /api/v1/repos/:owner/:repo/insights/contributors` | `git log` authors with commit counts + last commit | read |
| `GET /api/v1/repos/:owner/:repo/insights/commits?weeks=` | Commits per week (default 52) | read |
| `GET /api/v1/repos/:owner/:repo/insights/frequency?weeks=` | Additions/deletions per week via `git log --numstat` | read |
| `GET /api/v1/repos/:owner/:repo/insights/traffic` | Views/clones/top paths, last 14 days, from `request_logs` | read |
| `GET /api/v1/repos/:owner/:repo/insights/network` | Commit count + direct forks from the fork graph | read |
| `GET /api/v1/repos/:owner/:repo/insights/community` | Checklist: README / Licence / Code of Conduct / Contributing / issue + PR templates / SECURITY.md | read |
| `GET /api/v1/activity?repo=owner/name&limit=` | Recent events (pushes, issues, PRs, …) | optional |

## Repo settings — `src/routes/settings.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `PATCH /api/v1/repos/:owner/:repo/settings/general` | `{description?, website?, topics?, visibility?, default_branch?, has_issues?, has_projects?, has_wiki?, has_discussions?}` | Bearer (Admin) |
| `GET /api/v1/repos/:owner/:repo/settings/collaborators` | | read |
| `POST /api/v1/repos/:owner/:repo/settings/collaborators` | `{username, role: Read\|Triage\|Write\|Maintain\|Admin}` | Bearer (Admin) |
| `DELETE /api/v1/repos/:owner/:repo/settings/collaborators/:username` | | Bearer (Admin) |
| `GET /api/v1/repos/:owner/:repo/settings/branches/protection` | All branch protections for the repo | read |
| `GET /api/v1/repos/:owner/:repo/settings/branches/:branch/protection` | `{protection}` or `{protection: null}` | read |
| `POST /api/v1/repos/:owner/:repo/settings/branches/:branch/protection` | `{require_reviews?, required_approvals?, require_status_checks?, required_status_checks?, require_conversation_resolution?, block_force_push?, block_deletion?, restrict_pushers?}` | Bearer (Admin) |
| `DELETE /api/v1/repos/:owner/:repo/settings/branches/:branch/protection` | | Bearer (Admin) |
| `GET /api/v1/repos/:owner/:repo/settings/webhooks` | `has_secret` flag only — secrets are stored AES-256-GCM encrypted and never returned | read |
| `POST /api/v1/repos/:owner/:repo/settings/webhooks` | `{url, secret?, events?: ["*"\|...], content_type?, active?}` | Bearer (Admin) |
| `DELETE /api/v1/repos/:owner/:repo/settings/webhooks/:id` | | Bearer (Admin) |
| `GET /api/v1/repos/:owner/:repo/settings/webhooks/:id/deliveries` | Recent deliveries (status, response, success) | read |
| `POST /api/v1/repos/:owner/:repo/settings/webhooks/:id/ping` | Sends a `ping` event; returns the delivery | Bearer (Admin) |
| `POST /api/v1/repos/:owner/:repo/settings/webhooks/:id/deliveries/:did/redeliver` | Re-sends the stored payload with a fresh HMAC signature | Bearer (Admin) |
| `GET /api/v1/ssh/info` | SSH transport status: `{enabled, port, host_key_fingerprint, user}` — public, no auth. | — |
| `GET /api/v1/repos/:owner/:repo/settings/deploy-keys` | Fingerprints only. Deploy keys authenticate git-over-SSH for their own repo (read-only unless `read_only=false`). | read |
| `POST /api/v1/repos/:owner/:repo/settings/deploy-keys` | `{title, key, read_only?}` — SSH public key, `SHA256:` fingerprint | Bearer (Admin) |
| `DELETE /api/v1/repos/:owner/:repo/settings/deploy-keys/:id` | | Bearer (Admin) |

Webhook deliveries are `POST`ed as JSON with `X-GitHub-Event` and
`X-Hub-Signature-256` (`sha256=` HMAC of the body with the webhook
secret). Events: `issues`, `pull_request`, `workflow_run`, `release`,
`ping`, or `*` for everything.

## Organisations + Teams — `src/routes/orgs.ts`

| Method & path | Body / notes | Auth |
|---|---|---|
| `POST /api/v1/orgs` | `{slug, name, description?}` — creator becomes owner | Bearer |
| `GET /api/v1/orgs/:slug` | Org + members + repos | Bearer |
| `PATCH /api/v1/orgs/:slug` | `{name?, description?}` | Bearer (org owner) |
| `POST /api/v1/orgs/:slug/repos` | `{name, description?, visibility?}` — repo owned by the org (disk path under the org slug) | Bearer (org owner) |
| `GET /api/v1/orgs/:slug/members` | | Bearer (member) |
| `POST /api/v1/orgs/:slug/members` | `{username, role?: owner\|member}` — invites (notifies) the user | Bearer (org owner) |
| `DELETE /api/v1/orgs/:slug/members/:username` | | Bearer (org owner) |
| `GET /api/v1/orgs/:slug/audit-log?limit=` | Org audit trail (`audit_log_collab`) | Bearer (member) |
| `GET /api/v1/orgs/:slug/teams` | Teams with member/repo counts | Bearer (member) |
| `POST /api/v1/orgs/:slug/teams` | `{name, slug?, description?, visibility?: visible\|secret, parent_team_id?}` | Bearer (org owner) |
| `GET /api/v1/orgs/:slug/teams/:team` | Team + members + repos | Bearer (member) |
| `POST /api/v1/orgs/:slug/teams/:team/members` | `{username, role?: member\|maintainer}` — user must already be an org member | Bearer (org owner) |
| `DELETE /api/v1/orgs/:slug/teams/:team/members/:username` | | Bearer (org owner) |
| `POST /api/v1/orgs/:slug/teams/:team/repos` | `{repo: "org/name", permission: Read\|Triage\|Write\|Maintain\|Admin}` | Bearer (org owner) |
| `DELETE /api/v1/orgs/:slug/teams/:team/repos/:owner/:repo` | | Bearer (org owner) |

Team permissions are enforced by the shared role check (org owner =
Admin; team repo permission is the member's repo role).

## Discussions — `src/routes/discussions.ts`

Categories: `Announcements`, `Q&A`, `Ideas`, `General`
(Announcements are maintainers-only).

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/discussions?category=&sort=top` | With upvote + comment counts | read |
| `POST /api/v1/repos/:owner/:repo/discussions` | `{category, title, body?}` | Bearer |
| `GET /api/v1/repos/:owner/:repo/discussions/:n` | Discussion + comments | read |
| `POST /api/v1/repos/:owner/:repo/discussions/:n/comments` | `{body}` | Bearer |
| `POST /api/v1/repos/:owner/:repo/discussions/:n/upvote` | | Bearer |
| `DELETE /api/v1/repos/:owner/:repo/discussions/:n/upvote` | | Bearer |
| `POST /api/v1/repos/:owner/:repo/discussions/:n/answer/:commentId` | Q&A only; author or maintainer marks the answer | Bearer |
| `POST /api/v1/repos/:owner/:repo/discussions/:n/convert-to-issue` | Creates an issue from the discussion | Bearer (Triage+) |

## Gists — `src/routes/gists.ts`

Each gist is a tiny bare repo under `data/repos/_gists/<id>.git`;
revisions are real git commits.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/gists` | Public gists + own secret gists | optional |
| `POST /api/v1/gists` | `{description?, public?, files: {name: {content}} \| [{filename, content}]}` | Bearer |
| `GET /api/v1/gists/:id` | Gist + files | optional (secret: owner only) |
| `PATCH /api/v1/gists/:id` | `{description?, public?, files?}` — new commit = new revision | Bearer (owner) |
| `DELETE /api/v1/gists/:id` | Deletes DB row + bare repo | Bearer (owner) |
| `GET /api/v1/gists/:id/revisions` | Git log of the gist repo | optional |
| `POST /api/v1/gists/:id/fork` | | Bearer |
| `POST /api/v1/gists/:id/star` / `DELETE /api/v1/gists/:id/star` | | Bearer |
| `GET /api/v1/gists/:id/comments` | | optional |
| `POST /api/v1/gists/:id/comments` | `{body}` | Bearer |
| `GET /api/v1/users/:username/gists` | | optional |

## Security — `src/routes/security.ts` + `src/routes/security-scan.ts`

Honest scope (see also the contract and `docs/security-scanning.md`):
secret scanning on push is CORE's pre-receive hook (local-pattern
scanning, not GitHub's partner catalogue). Code scanning is a local
pattern scanner (SAST-lite, NOT CodeQL); Dependabot matches manifests
against a curated built-in advisory database (100+ entries, NOT the GitHub
Advisory Database). Both scan automatically on push to the default
branch and on demand.

| Method & path | Body / notes | Auth |
|---|---|---|
| `GET /api/v1/repos/:owner/:repo/security/overview` | `security_policy_present`, open vulnerability reports, dependencies tracked, `secret_scanning` status, `code_scanning: {enabled: true, open_alerts}`, `dependabot: {enabled: true, advisory_db_entries, advisory_db_updated, open_alerts}` | read |
| `GET /api/v1/repos/:owner/:repo/security/policy` | Renders `SECURITY.md` from the default branch (404 when absent) | read |
| `GET /api/v1/repos/:owner/:repo/security/vulnerabilities?state=` | Private reports — Write+ only | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/security/vulnerabilities` | `{title, body?, severity?: low\|medium\|high\|critical}` — private: visible only to maintainers | Bearer (Triage+) |
| `PATCH /api/v1/repos/:owner/:repo/security/vulnerabilities/:n` | `{state?: open\|fixed\|dismissed, severity?}` | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/security/dependencies?ref=&refresh=true` | Dependency graph from manifests (`package.json`, `requirements.txt`, `go.mod`, `Cargo.toml`, `composer.json`, `Gemfile`); `refresh=true` re-parses and stores | read |
| `GET /api/v1/repos/:owner/:repo/security/sbom?ref=` | SPDX 2.3 JSON export | read |
| `GET /api/v1/repos/:owner/:repo/security/code-scanning/rules` | Built-in + secret rules, custom-rule file format | read |
| `GET /api/v1/repos/:owner/:repo/security/code-scanning/alerts?ref=&state=&severity=&rule=` | Alerts for a ref (default: default branch), with per-state counts | read |
| `GET /api/v1/repos/:owner/:repo/security/code-scanning/alerts/:n` | Alert detail | read |
| `PATCH /api/v1/repos/:owner/:repo/security/code-scanning/alerts/:n` | `{state: open\|dismissed, dismissed_reason?: false-positive\|wont-fix\|used-in-tests}` | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/security/code-scanning/scan` | `{ref?}` — run the scan now | Bearer (Write+) |
| `GET /api/v1/repos/:owner/:repo/security/dependabot/database` | Advisory DB metadata: version, updated date, entry count, honest coverage note | read |
| `GET /api/v1/repos/:owner/:repo/security/dependabot/alerts?ref=&state=&severity=&ecosystem=` | Alerts for a ref, with per-state counts | read |
| `GET /api/v1/repos/:owner/:repo/security/dependabot/alerts/:n` | Alert detail | read |
| `PATCH /api/v1/repos/:owner/:repo/security/dependabot/alerts/:n` | `{state: open\|dismissed, dismissed_reason?}` | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/security/dependabot/scan` | `{ref?}` — run the scan now | Bearer (Write+) |
| `POST /api/v1/repos/:owner/:repo/security/dependabot/alerts/:n/fix` | Create a Dependabot fix PR (branch `dependabot/<eco>/<pkg>-<fixed>`, bumps the manifest) | Bearer (Write+) |

## GraphQL — `src/routes/graphql.ts` + `src/graphql/`

Lihat **`docs/GraphQL.md`** (skema lengkap + contoh). Ringkas:

| Method & path | Body / notes | Auth |
|---|---|---|
| `POST /graphql` | `{query, variables?, operationName?}` → `{data, errors?}` (selalu HTTP 200 bila query bisa dieksekusi). Introspeksi (`__schema`/`__type`) aktif. | Bearer (JWT/PAT), opsional — repo privat tidak terlihat tanpa hak baca |
| `GET /graphql` | Tanpa `?query=` → explorer HTML; dengan `?query=...` → menjalankan query | sama |
| Query | `viewer`, `user(login:)`, `repository(owner:, name:)`, `search(type:, query:, first:, after:)` | — |
| Mutation | `createIssue`, `addIssueComment`, `closeIssue`, `addStar`, `removeStar` | Bearer |
