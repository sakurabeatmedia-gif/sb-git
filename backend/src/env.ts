import * as fs from "fs";
import * as path from "path";

/** Minimal .env loader (no dotenv dependency). Reads backend/.env if present. */
export function loadEnv(): void {
  const candidates = [
    path.join(__dirname, "..", ".env"),
    path.join(process.cwd(), ".env"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
    break;
  }
}

// Load .env on import, before `config` is evaluated below.
loadEnv();

/**
 * Host aplikasi (tanpa skema/port) dari PUBLIC_URL, untuk routing
 * Pages-by-hostname: request ke host ini adalah dashboard/aplikasi,
 * bukan Pages. Default = host live SB Git.
 */
function publicUrlHost(): string {
  const raw = process.env.PUBLIC_URL || "";
  try {
    if (raw) return new URL(raw).hostname.toLowerCase();
  } catch {
    /* PUBLIC_URL tidak valid — pakai default di bawah */
  }
  return "git.sbmedia.my.id";
}

export const config = {
  port: Number(process.env.PORT || 3001),
  host: process.env.HOST || "0.0.0.0",
  httpsPort: Number(process.env.HTTPS_PORT || 3443),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgres://sbgit@localhost:5432/sbgit",
  adminJwtSecret: requireAdminJwtSecret(),
  reposDir: path.resolve(
    __dirname,
    "..",
    process.env.REPOS_DIR || "../data/repos",
  ),
  // Release asset storage. Overridable (RELEASES_DIR) so E2E runs can
  // point it at a throwaway dir instead of the production data dir.
  releasesDir: path.resolve(
    __dirname,
    "..",
    process.env.RELEASES_DIR || "../data/releases",
  ),
  publicUrl: process.env.PUBLIC_URL || "",
  publicUrlHost: publicUrlHost(),
  // Domain custom Pages (riset §7). Semua opsional: tanpa env ini,
  // routing custom domain nonaktif dan Pages berperilaku seperti sekarang.
  pagesSuffix: process.env.SB_GIT_PAGES_SUFFIX || "pages.sbmedia.my.id",
  pagesOriginHost: process.env.SB_GIT_PAGES_ORIGIN_HOST || "pages-origin.sbmedia.my.id",
  edgeSecret: process.env.SBGIT_EDGE_SECRET || "",
  // Mode service Pages-only (jalur A — pisah service Railway, lihat
  // docs/pages-service-split.md). PAGES_SERVICE=1: binary yang sama
  // jalan sebagai service Pages saja (hanya /health + host-routing
  // Pages; tanpa dashboard/API/git/domain-sync). Default 0: service
  // aplikasi penuh seperti sekarang.
  pagesService:
    process.env.PAGES_SERVICE === "1" ||
    (process.env.PAGES_SERVICE || "").toLowerCase() === "true",
  // Upstream git HTTP untuk mirror malas Pages (Fase 2, lihat
  // ensurePagesMirrorRepo di git.ts): service Pages-only TIDAK punya
  // repo di volumenya sendiri (volume Railway per-service, tidak bisa
  // dibagi), jadi ia clone --mirror dari service aplikasi (publik,
  // tanpa auth) saat repo belum ada di disk lokal, lalu fetch berkala.
  // Default = host live SB Git.
  pagesUpstream: (process.env.SBGIT_PAGES_UPSTREAM || "https://git.sbmedia.my.id").replace(/\/+$/, ""),
  // Interval refresh mirror (menit) di mode Pages-only.
  pagesMirrorTtlMinutes: Number(process.env.SBGIT_PAGES_MIRROR_TTL_MINUTES || 15),
  rateLimitAuth: Number(process.env.RATE_LIMIT_AUTH || 100),
  rateLimitGlobal: Number(process.env.RATE_LIMIT_GLOBAL || 300),
  // Git-over-SSH transport (src/ssh.ts, ronde 6 G-1). Default port
  // 2222: port 22 needs a privileged bind. On Railway the SSH
  // listener is NOT reachable on the public HTTPS domain or on port
  // 22: expose it with a Railway TCP Proxy (service Settings →
  // Networking → TCP Proxy, internal port 2222) and publish the proxy
  // address here — SSH_PUBLIC_HOST=<proxy host, e.g.
  // xxx.proxy.rlwy.net>, SSH_PUBLIC_PORT=<proxy port>. The dashboard
  // then shows ssh://git@<public host>:<public port>/owner/repo.git.
  // Locally both stay empty and the dashboard falls back to the page
  // hostname + SSH_PORT. SSH_ENABLED=false disables only the SSH
  // listener (HTTP keeps running).
  sshPort: Number(process.env.SSH_PORT || 2222),
  sshEnabled:
    process.env.SSH_ENABLED !== "false" && process.env.SSH_ENABLED !== "0",
  // Public SSH address (Railway TCP Proxy, see comment above).
  // SSH_PUBLIC_PORT=0 (default) means "same as SSH_PORT".
  sshPublicHost: process.env.SSH_PUBLIC_HOST || "",
  sshPublicPort: Number(process.env.SSH_PUBLIC_PORT || 0),
  // Host key SSH: SSH_HOST_KEY_PATH menunjuk file kunci (default
  // data/ssh/host_key, dibuat otomatis bila belum ada); SSH_HOST_KEY
  // berisi PEM kunci itu sendiri (untuk pinning antar-deploy tanpa
  // volume — ditulis ke SSH_HOST_KEY_PATH bila file belum ada).
  // Untuk host key yang PERSISTEN di Railway, set SSH_HOST_KEY_PATH ke
  // dalam volume, mis. /data/repos/.ssh/host_key — default
  // data/ssh/host_key hidup di disk ephemeral dan hilang tiap deploy,
  // sehingga fingerprint berubah dan klien melihat peringatan
  // host-key-changed.
  sshHostKeyPath: process.env.SSH_HOST_KEY_PATH || "",
  sshHostKey: process.env.SSH_HOST_KEY || "",
  // TLS for the local HTTPS listener (3443). Real deployments terminate
  // TLS at Caddy (see deploy/Caddyfile) and only need plain HTTP 3001.
  tlsCert: process.env.TLS_CERT || "",
  tlsKey: process.env.TLS_KEY || "",
};

/** Resolve the TLS cert/key pair, if present on disk. */
export function tlsFiles(): { cert: string; key: string } | null {
  const candidates: Array<{ cert: string; key: string }> = [];
  if (config.tlsCert && config.tlsKey) {
    candidates.push({ cert: config.tlsCert, key: config.tlsKey });
  }
  candidates.push({
    cert: path.resolve(__dirname, "..", "..", "data", "tls", "cert.pem"),
    key: path.resolve(__dirname, "..", "..", "data", "tls", "key.pem"),
  });
  for (const c of candidates) {
    if (fs.existsSync(c.cert) && fs.existsSync(c.key)) return c;
  }
  return null;
}

/**
 * Live-site guard: the admin JWT secret must be a real, private secret.
 * Refuse to start with a missing, placeholder, or short secret unless
 * local development explicitly opts in with ALLOW_INSECURE_DEFAULTS=true.
 */
function requireAdminJwtSecret(): string {
  const secret = process.env.ADMIN_JWT_SECRET || "";
  const isPlaceholder =
    !secret ||
    secret.length < 32 ||
    secret.startsWith("change-") ||
    secret.startsWith("<") ||
    secret === "change-me-to-a-long-random-secret";
  if (!isPlaceholder) return secret;
  if (process.env.ALLOW_INSECURE_DEFAULTS === "true") {
    // eslint-disable-next-line no-console
    console.warn(
      "[sbgit] WARNING: running with an insecure default ADMIN_JWT_SECRET. Local development only — never use this on a live site.",
    );
    return "change-me-to-a-long-random-secret";
  }
  throw new Error(
    "ADMIN_JWT_SECRET is missing, a placeholder, or shorter than 32 characters. " +
      "Set it to a long random value (e.g. `openssl rand -hex 32`) before starting SB Git. " +
      "For local development only, set ALLOW_INSECURE_DEFAULTS=true.",
  );
}
