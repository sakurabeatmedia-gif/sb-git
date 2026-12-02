/**
 * SB Git — git transport over SSH (Tim SB Git Lanjutan, ronde 6, G-1).
 *
 * GitHub parity: users can clone/fetch/push with the familiar
 * `git@host:owner/repo.git` URL, authenticating with an SSH key they
 * already registered in Settings → SSH keys. Deploy keys
 * (repo settings) work too, scoped to their own repo (read-only unless
 * created with read_only=false).
 *
 * How it works (no system sshd, no root, no extra daemon): a Node
 * `ssh2` server listens on SSH_PORT (default 2222). Public-key auth
 * looks the offered key's SHA256 fingerprint up in `ssh_keys` (then
 * `deploy_keys`) — and then VERIFIES the signature against the
 * presented public key (ssh2 does not verify signatures itself; see
 * verifyPublicKeySignature — accepting on fingerprint alone would let
 * anyone in with a victim's public key). A stolen fingerprint alone
 * is useless; possession of the private key is proven on every login.
 * The only commands accepted are `git-upload-pack` / `git-receive-pack`
 * for one `owner/repo` path, spawned directly (never through a shell)
 * against the same bare repo the HTTPS transport uses, with the same
 * shared pre-receive hook (branch protection + secret scanning) via
 * GIT_CONFIG_PARAMETERS, and the same access rules as routes/git.ts.
 *
 * No shell access: `ssh -T git@host` gets GitHub's greeting and exits.
 *
 * Privacy / oracle rules (same as the HTTPS transport):
 *  - Auth happens BEFORE any repo is resolved, and an unknown key is
 *    rejected the same way regardless of which repo was requested.
 *  - A repo that does not exist and a repo the key may not read fail
 *    with the IDENTICAL generic "repository not found" message.
 *  - Only a caller who can already read the repo gets a specific
 *    "no Write access" message on push — same as HTTPS.
 *
 * Anonymous SSH clone is impossible by construction: the SSH protocol
 * itself requires public-key auth before any command runs, and GitHub
 * behaves the same way (an unregistered key gets "Permission denied
 * (publickey)"). Public repos are readable by ANY registered key.
 *
 * Host key: `data/ssh/host_key` (ed25519, generated on first start
 * with ssh-keygen). Pin it across deploys with SSH_HOST_KEY (PEM
 * content) or SSH_HOST_KEY_PATH — otherwise each fresh deploy (no
 * volume) generates a new host key and clients see a host-key-changed
 * warning, exactly as with any fresh sshd. For a persistent host key
 * on Railway, point SSH_HOST_KEY_PATH inside the volume, e.g.
 * `/data/repos/.ssh/host_key` (ensureHostKey creates the parent
 * directory); never put a host key under plain `/data` outside the
 * volume mount — it does not survive redeploys.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { execFile } from "child_process";
import type { FastifyInstance } from "fastify";
import { Server as SshServer, utils as ssh2utils } from "ssh2";
import type { AuthContext, ServerChannel, Session } from "ssh2";
import { pool } from "./db";
import { config } from "./env";
import { gitServerConfigParams, resolveRepoDiskPath } from "./git";
import {
  audit,
  canReadRepoAsync,
  canWriteRepo,
  getRepo,
  isValidRepoName,
  isValidUsername,
  sshFingerprint,
} from "./util";

export type SshIdentity =
  | { kind: "user"; userId: string; username: string }
  | { kind: "deploy"; repoId: string; title: string; readOnly: boolean };

export type SshInfo = {
  enabled: boolean;
  port: number | null;
  host_key_fingerprint: string | null;
  /** Public address clients actually connect to (Railway TCP Proxy).
   * Null/0 when unset — the dashboard then falls back to the page
   * hostname + internal port. */
  public_host: string | null;
  public_port: number | null;
};

/** Live state for GET /api/v1/ssh/info (set by startSshServer). */
const liveInfo: SshInfo = { enabled: false, port: null, host_key_fingerprint: null, public_host: null, public_port: null };

/** Public info endpoint: host/port/fingerprint only — nothing sensitive. */
export function registerSshInfoRoute(app: FastifyInstance): void {
  app.get("/api/v1/ssh/info", async () => ({
    enabled: liveInfo.enabled,
    port: liveInfo.port,
    host_key_fingerprint: liveInfo.host_key_fingerprint,
    public_host: liveInfo.public_host,
    public_port: liveInfo.public_port,
    user: "git",
  }));
}

/* ------------------------------------------------------------------ */
/* Host key                                                            */
/* ------------------------------------------------------------------ */

export function sshHostKeyPath(): string {
  if (config.sshHostKeyPath) return path.resolve(config.sshHostKeyPath);
  return path.resolve(__dirname, "..", "..", "data", "ssh", "host_key");
}

function runOk(
  cmd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err as { code?: number }).code || 1 : 0, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

/**
 * Ensure a host key exists and return its private-key bytes + public
 * fingerprint. Generates an ed25519 key with ssh-keygen on first run.
 */
export async function ensureHostKey(): Promise<{ privateKey: Buffer; fingerprint: string | null }> {
  const keyPath = sshHostKeyPath();
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  if (config.sshHostKey && !fs.existsSync(keyPath)) {
    // Pinned via env (deploy): support both real newlines and \n escapes.
    const pem = config.sshHostKey.replace(/\\n/g, "\n");
    fs.writeFileSync(keyPath, pem.endsWith("\n") ? pem : pem + "\n", { mode: 0o600 });
  }
  if (!fs.existsSync(keyPath)) {
    const r = await runOk("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyPath]);
    if (r.code !== 0 || !fs.existsSync(keyPath)) {
      throw new Error(`could not generate SSH host key (${r.stderr.trim() || "ssh-keygen failed"})`);
    }
  }
  fs.chmodSync(keyPath, 0o600);
  const privateKey = fs.readFileSync(keyPath);
  let fingerprint: string | null = null;
  const pubPath = keyPath + ".pub";
  if (fs.existsSync(pubPath)) {
    fingerprint = sshFingerprint(fs.readFileSync(pubPath, "utf8"));
  }
  if (!fingerprint) {
    // Derive the public key from the private one (covers env-pinned
    // keys whose .pub was never written).
    const r = await runOk("ssh-keygen", ["-y", "-f", keyPath]);
    if (r.code === 0 && r.stdout.trim()) {
      fingerprint = sshFingerprint(r.stdout.trim());
      try { fs.writeFileSync(pubPath, r.stdout.trim() + "\n", { mode: 0o644 }); } catch { /* ignore */ }
    }
  }
  return { privateKey, fingerprint };
}

/* ------------------------------------------------------------------ */
/* Command parsing (pure — unit-tested in backend/tests/)              */
/* ------------------------------------------------------------------ */

export type GitSshCommand = {
  command: "git-upload-pack" | "git-receive-pack";
  owner: string;
  repo: string;
};

/** Unquote one shell-style argument (single/double quotes or bare). */
function unquoteArg(arg: string): string | null {
  const s = arg.trim();
  if (!s) return null;
  if (s.startsWith("'")) {
    // 'a'\''b' → a'b (the only escape git's shell-quoting produces).
    if (!s.endsWith("'") || s.length < 2) return null;
    return s.slice(1, -1).replace(/'"'"'/g, "'");
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return null;
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (/[\s'"]/.test(s)) return null;
  return s;
}

/**
 * Parse the exec command a git client sends over SSH, e.g.
 * `git-upload-pack 'owner/repo.git'`. Returns null for anything else
 * (including flags, extra args, absolute paths, `..`, or a missing
 * `.git`-style repo path) — the caller rejects those uniformly.
 */
export function parseGitSshCommand(cmd: string): GitSshCommand | null {
  const m = cmd.trim().match(/^(git-upload-pack|git-receive-pack)\s+(.+)$/);
  if (!m) return null;
  const rawPath = unquoteArg(m[2].trim());
  if (rawPath === null) return null;
  let p = rawPath.replace(/^\/+/, "");
  if (p.endsWith(".git")) p = p.slice(0, -4);
  const parts = p.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  if (!isValidUsername(owner)) return null;
  if (!isValidRepoName(repo)) return null;
  return { command: m[1] as GitSshCommand["command"], owner, repo };
}

/** SHA256 fingerprint of a raw public-key blob (ssh2 ctx.key.data). */
export function fingerprintOfBlob(blob: Buffer): string {
  return "SHA256:" + crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

/** Stored fingerprints are compared padding-insensitively: user keys
 * strip `=` (util.sshFingerprint) while deploy keys keep it. */
function fingerprintsEqual(a: string, b: string): boolean {
  return a.replace(/=+$/, "") === b.replace(/=+$/, "");
}

/**
 * Verify an SSH public-key signature (pure — unit-tested).
 *
 * ssh2 does NOT verify the signature itself: `ctx.accept()` merely
 * signals success, and the parsed `ctx.blob`/`ctx.signature` are
 * handed to the application for verification (see the ssh2 README
 * server example: `key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)`).
 * Accepting a known fingerprint WITHOUT this check would let anyone
 * log in with a victim's PUBLIC key alone — public keys are public.
 * The no-signature probe (client asking "is this key acceptable?")
 * is the only case that skips verification, and it proves nothing:
 * the signed request that follows is verified here.
 */
export function verifyPublicKeySignature(
  keyData: Buffer,
  blob: Buffer,
  signature: Buffer,
  hashAlgo?: string,
): boolean {
  try {
    const parsed = ssh2utils.parseKey(keyData);
    if (parsed instanceof Error) return false;
    return parsed.verify(blob, signature, hashAlgo) === true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Auth: fingerprint → identity                                        */
/* ------------------------------------------------------------------ */

export async function lookupSshIdentity(fingerprint: string): Promise<SshIdentity | null> {
  const users = await pool.query<{ id: string; username: string; fingerprint: string }>(
    "SELECT u.id, u.username, k.fingerprint FROM ssh_keys k JOIN users u ON u.id = k.user_id",
  );
  for (const row of users.rows) {
    if (fingerprintsEqual(row.fingerprint, fingerprint)) {
      return { kind: "user", userId: row.id, username: row.username };
    }
  }
  // Deploy keys live in a table created on first use (settings.ts);
  // a missing table just means no deploy key exists yet.
  try {
    const deploy = await pool.query<{ repo_id: string; title: string; fingerprint: string; read_only: boolean }>(
      "SELECT repo_id, title, fingerprint, read_only FROM deploy_keys",
    );
    for (const row of deploy.rows) {
      if (fingerprintsEqual(row.fingerprint, fingerprint)) {
        return { kind: "deploy", repoId: row.repo_id, title: row.title, readOnly: row.read_only };
      }
    }
  } catch {
    /* table missing — no deploy keys */
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const MAX_AUTH_ATTEMPTS = 5;

export async function startSshServer(): Promise<SshInfo> {
  if (!config.sshEnabled) {
    // eslint-disable-next-line no-console
    console.log("[sbgit] SSH transport disabled (SSH_ENABLED=false)");
    return liveInfo;
  }
  const { privateKey, fingerprint } = await ensureHostKey();

  const server = new SshServer(
    { hostKeys: [privateKey] },
    (client) => {
      let identity: SshIdentity | null = null;
      let authAttempts = 0;

      client.on("authentication", (ctx: AuthContext) => {
        if (ctx.method !== "publickey") {
          return ctx.reject(["publickey"]);
        }
        if (++authAttempts > MAX_AUTH_ATTEMPTS) {
          client.end();
          return;
        }
        if (!ctx.key || !ctx.key.data) return ctx.reject(["publickey"]);
        const fp = fingerprintOfBlob(ctx.key.data as Buffer);
        // ssh2 verifies NOTHING itself (see verifyPublicKeySignature):
        // a known fingerprint only authorises the PROBE ("is this key
        // acceptable?"); the signed request that follows must prove
        // possession of the private key, or auth fails. Unknown
        // fingerprints are rejected identically whether or not a
        // signature was offered (no oracle).
        lookupSshIdentity(fp)
          .then((found) => {
            if (!found) return ctx.reject(["publickey"]);
            if (ctx.signature) {
              const blob = ctx.blob as Buffer | undefined;
              const sig = ctx.signature as Buffer | undefined;
              if (
                !blob ||
                !sig ||
                !verifyPublicKeySignature(ctx.key.data as Buffer, blob, sig, ctx.hashAlgo)
              ) {
                return ctx.reject(["publickey"]);
              }
            }
            identity = found;
            ctx.accept();
          })
          .catch(() => ctx.reject(["publickey"]));
      });

      client.on("ready", () => {
        client.on("session", (accept: () => Session, reject: () => void) => {
          let session: Session;
          try {
            session = accept();
          } catch {
            reject();
            return;
          }
          session.on("pty", (_accept: () => void, rejectPty: () => void) => {
            // git never needs a pty; reject it rather than allocating one.
            rejectPty();
          });
          session.on("shell", (acceptShell: () => ServerChannel, _rejectShell: () => void) => {
            // GitHub-style greeting, no interactive shell.
            const stream = acceptShell();
            const who =
              identity?.kind === "user"
                ? identity.username
                : identity?.kind === "deploy"
                  ? `deploy key "${identity.title}"`
                  : "user";
            stream.write(`Hi ${who}! You've successfully authenticated, but SB Git does not provide shell access.\n`);
            stream.exit(0);
            stream.end();
          });
          session.on("exec", (acceptExec: () => ServerChannel, rejectExec: () => void, info: { command: string }) => {
            void handleExec(acceptExec, rejectExec, info.command, identity).catch(() => {
              try { rejectExec(); } catch { /* ignore */ }
            });
          });
        });
      });

      client.on("error", () => {
        try { client.end(); } catch { /* ignore */ }
      });
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.sshPort, config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  liveInfo.enabled = true;
  liveInfo.port = config.sshPort;
  liveInfo.host_key_fingerprint = fingerprint;
  liveInfo.public_host = config.sshPublicHost || null;
  liveInfo.public_port = config.sshPublicPort || config.sshPort;
  // eslint-disable-next-line no-console
  console.log(
    `[sbgit] SSH (git transport) listening on ${config.host}:${config.sshPort}` +
      (fingerprint ? ` — host key ${fingerprint}` : "") +
      (config.sshPublicHost
        ? ` — public ssh://git@${config.sshPublicHost}:${config.sshPublicPort || config.sshPort}`
        : ""),
  );
  return liveInfo;
}

/** Generic "not found" — identical for missing repos and repos the
 * caller may not read, so the message never leaks repo existence. */
function denyNotFound(stream: ServerChannel, repoPath: string): void {
  stream.stderr.write(`fatal: repository '${repoPath}' not found\n`);
  stream.exit(128);
  stream.end();
}

async function handleExec(
  acceptExec: () => ServerChannel,
  rejectExec: () => void,
  command: string,
  identity: SshIdentity | null,
): Promise<void> {
  const parsed = parseGitSshCommand(command);
  if (!parsed || !identity) {
    const stream = acceptExec();
    stream.stderr.write("fatal: unsupported command or unauthenticated session\n");
    stream.exit(128);
    stream.end();
    return;
  }
  const { owner, repo: repoName } = parsed;
  const isPush = parsed.command === "git-receive-pack";
  const stream = acceptExec();

  const repo = await getRepo(owner, repoName);
  const repoPath = `${owner}/${repoName}.git`;

  // --- Deploy-key identity: scoped to exactly one repo. ---
  if (identity.kind === "deploy") {
    if (!repo || repo.id !== identity.repoId) {
      denyNotFound(stream, repoPath);
      return;
    }
    if (isPush && identity.readOnly) {
      stream.stderr.write("remote: error: Deploy key is read-only; push is not allowed.\n");
      stream.exit(128);
      stream.end();
      return;
    }
    // Read (and write, when not read-only) allowed for its own repo.
    return runGitPack(stream, parsed, repoPath, null, repo.id, `deploy key "${identity.title}"`, !!repo.org_id);
  }

  // --- User identity: same rules as the HTTPS transport. ---
  const user = await pool
    .query<{ id: string; username: string; email: string; password_hash: string; bio: string | null; location: string | null; website: string | null; company: string | null; is_admin: boolean; use_noreply_email: boolean; totp_enabled: boolean; totp_secret: string | null; backup_codes: string[] | null; created_at: string; updated_at: string }>(
      "SELECT * FROM users WHERE id=$1",
      [identity.userId],
    )
    .then((r) => r.rows[0] || null)
    .catch(() => null);
  if (!user) {
    denyNotFound(stream, repoPath);
    return;
  }
  if (!repo) {
    denyNotFound(stream, repoPath);
    return;
  }
  if (!(await canReadRepoAsync(user, repo))) {
    denyNotFound(stream, repoPath);
    return;
  }
  if (isPush && !(await canWriteRepo(user, repo))) {
    stream.stderr.write("remote: error: You do not have Write access to this repository\n");
    stream.exit(128);
    stream.end();
    return;
  }
  return runGitPack(stream, parsed, repoPath, user.id, repo.id, user.username, !!repo.org_id);
}

function runGitPack(
  stream: ServerChannel,
  parsed: GitSshCommand,
  repoPath: string,
  actorUserId: string | null,
  repoId: string,
  actorLabel: string,
  isOrg: boolean,
): void {
  const isPush = parsed.command === "git-receive-pack";
  const diskPath = resolveRepoDiskPath(parsed.owner, parsed.repo, isOrg);
  if (!fs.existsSync(diskPath)) {
    denyNotFound(stream, repoPath);
    return;
  }

  // NB: the subcommand is the SPACE form ("upload-pack"), not the
  // dashed form — `git git-upload-pack` is not a git command.
  const subcommand = parsed.command === "git-upload-pack" ? "upload-pack" : "receive-pack";
  const child = spawn("git", [subcommand, diskPath], {
    env: {
      ...process.env,
      // Same caller-config trick as the HTTPS transport: our
      // core.hooksPath lands after the VM git wrapper's /dev/null, so
      // the shared pre-receive hook (branch protection + secret
      // scanning) runs for SSH pushes too.
      GIT_CONFIG_PARAMETERS: gitServerConfigParams(),
      // B-4 (integrasi): teruskan identitas aktor ke pre-receive hook,
      // sama seperti transport HTTPS (REMOTE_USER) — supaya
      // restrict_pushers berlaku untuk push SSH juga.
      REMOTE_USER: actorLabel,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.on("error", (err) => {
    try {
      stream.stderr.write(`fatal: could not start ${parsed.command}: ${err.message}\n`);
      stream.exit(128);
      stream.end();
    } catch { /* ignore */ }
  });

  // Pipes MUST use { end: false }: ssh2's channel stream sends
  // SSH_MSG_CHANNEL_CLOSE as soon as its writable side finishes
  // (Channel.js onFinish: eof() + close() for server channels), and
  // exit() is silently dropped once the channel is closing. So the
  // exit status has to go out BEFORE end() — end() is called only in
  // the close handler below, after stream.exit(code). With the
  // default pipe() behaviour the child exiting closed the channel
  // first and git clients saw "Exit status -1" / "remote transport
  // reported error" even though the pack itself arrived fine.
  child.stdout.pipe(stream, { end: false });
  child.stderr.pipe(stream.stderr, { end: false });
  stream.pipe(child.stdin);

  child.on("close", (code) => {
    if (code === 0 && isPush) {
      // Best-effort push audit; must never fail the push.
      audit(actorUserId, "push", repoId, { via: "ssh", actor: actorLabel }).catch(() => undefined);
    }
    try {
      stream.exit(code ?? 128);
      stream.end();
    } catch { /* ignore */ }
  });
}
