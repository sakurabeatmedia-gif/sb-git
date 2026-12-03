import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { config } from "./env";
import { run, runOk } from "./util";

/* ------------------------------------------------------------------ */
/* Secret patterns for local-pattern push scanning. These are generic  */
/* well-known shapes (AWS keys, private-key headers, common token      */
/* prefixes) — this is local-pattern scanning, NOT GitHub's partner    */
/* catalogue. The same list is used by the pre-receive hook.           */
/* ------------------------------------------------------------------ */
export const SECRET_PATTERNS: Array<{ name: string; source: string }> = [
  { name: "AWS access key", source: "(?:AKIA|ASIA)[0-9A-Z]{16}" },
  { name: "AWS secret key assignment", source: "aws_secret_access_key\\s*[=:]\\s*['\"]?[A-Za-z0-9/+=]{40}" },
  { name: "private key", source: "-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----" },
  { name: "GitHub personal token", source: "ghp_[A-Za-z0-9]{20,}" },
  { name: "GitHub fine-grained token", source: "github_pat_[A-Za-z0-9_]{20,}" },
  { name: "GitHub OAuth token", source: "gho_[A-Za-z0-9]{20,}" },
  { name: "SB Git personal token", source: "sbgit_pat_[0-9a-f]{32}" },
  { name: "Slack token", source: "xox[baprs]-[A-Za-z0-9-]{10,}" },
  { name: "generic API key assignment", source: "(?:api[_-]?key|apikey|access[_-]?token|secret[_-]?key)\\s*[=:]\\s*['\"][A-Za-z0-9_\\-]{16,}['\"]" },
  { name: "generic bearer token", source: "Bearer\\s+[A-Za-z0-9_\\-\\.]{20,}" },
  { name: "password assignment", source: "password\\s*[=:]\\s*['\"][^'\"]{8,}['\"]" },
];

export function scanTextForSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const p of SECRET_PATTERNS) {
    if (new RegExp(p.source).test(text)) hits.push(p.name);
  }
  return [...new Set(hits)];
}

/**
 * Disk layout bare repo (Tim SB Git Lanjutan, ronde 3, item 4).
 *
 *   personal: <reposDir>/<owner>/<repo>.git          (tidak berubah)
 *   org:      <reposDir>/orgs/<org>/<repo>.git        (BARU)
 *
 * Sebelumnya repo org berbagi layout personal, sehingga personal
 * acme/web dan org acme/web bertabrakan pada SATU direktori yang sama
 * (createBareRepo diam-diam memakai ulang dir yang sudah ada).
 *
 * Kompatibilitas mundur: repo org yang SUDAH ADA di live masih di path
 * lama. Semua pembacaan memakai resolveRepoDiskPath(): path baru
 * diutamakan, bila tidak ada, fallback ke path lama; bila keduanya
 * tidak ada, kembalikan path baru (target pembuatan). TIDAK ada migrasi
 * otomatis massal — repo lama pindah ke skema baru secara malas
 * (lazy-move) saat di-transfer (rename) atau saat dihapus-dibuat ulang.
 */
export const ORG_REPOS_SUBDIR = "orgs";

/** Path lama (dipakai repo personal, dan repo org sebelum pemisahan). */
export function legacyRepoDiskPath(owner: string, repo: string): string {
  return path.join(config.reposDir, owner, `${repo}.git`);
}

/** Path kanonis (target pembuatan): org di bawah orgs/, personal tetap. */
export function newRepoDiskPath(owner: string, repo: string, isOrg = false): string {
  return isOrg
    ? path.join(config.reposDir, ORG_REPOS_SUBDIR, owner, `${repo}.git`)
    : legacyRepoDiskPath(owner, repo);
}

/**
 * Path baca dengan fallback skema lama (lihat header di atas): repo org
 * baru diutamakan, bila tidak ada, fallback ke path lama; bila keduanya
 * tidak ada, kembalikan path baru (target pembuatan). Untuk repo
 * personal hasilnya sama dengan newRepoDiskPath().
 */
export function repoDiskPath(owner: string, repo: string, isOrg = false): string {
  if (!isOrg) return legacyRepoDiskPath(owner, repo);
  const next = newRepoDiskPath(owner, repo, true);
  if (fs.existsSync(next)) return next;
  const legacy = legacyRepoDiskPath(owner, repo);
  return fs.existsSync(legacy) ? legacy : next;
}

/** Alias eksplisit untuk repoDiskPath() (dipakai transport git). */
export function resolveRepoDiskPath(owner: string, repo: string, isOrg = false): string {
  return repoDiskPath(owner, repo, isOrg);
}

export function repoExistsOnDisk(owner: string, repo: string, isOrg = false): boolean {
  return fs.existsSync(resolveRepoDiskPath(owner, repo, isOrg));
}

/* ------------------------------------------------------------------ */
/* Mirror malas repo untuk service Pages-only (Fase 2, Tim SB Git      */
/* Domain).                                                             */
/*                                                                      */
/* AKAR MASALAH: volume Railway itu per-service dan TIDAK bisa dibagi.  */
/* Service sb-git-pages punya volume sendiri (/data/repos) yang mulai   */
/* KOSONG, sementara servePagesRepo (routes/repos.ts) hanya membaca     */
/* bare repo dari disk lokal (git --git-dir <barePath> cat-file/show) — */
/* tidak pernah clone, fetch, atau memanggil service aplikasi. Akibatnya */
/* Pages TIDAK PERNAH bisa menyajikan repo apa pun, seberapa benar pun  */
/* routing wildcard-nya: resolvePagesRepo menemukan repo di Postgres    */
/* (DATABASE_URL dipakai bersama), lalu servePagesRepo 404 karena        */
/* barePath tidak ada. Smoke test lokal tidak menangkap ini karena di    */
/* dev kedua mode berbagi SATU REPOS_DIR yang sama.                     */
/*                                                                      */
/* PERBAIKAN: saat bare repo belum ada di disk lokal DAN proses ini     */
/* jalan sebagai service Pages-only (PAGES_SERVICE=1), clone --mirror   */
/* dari service aplikasi lewat git HTTP publik (tanpa auth, sudah        */
/* terbukti live: git ls-remote                                        */
/* https://git.sbmedia.my.id/fikri-sbmedia/nara-novel.git HEAD ->       */
/* 30390344...). Clone --mirror mengambil SEMUA ref, dan fetch berkala  */
/* (refspec mirror +refs/*:refs/*) memperbarui branch lokal gh-pages    */
/* sehingga push baru tersaji setelah TTL habis (default 15 menit).     */
/* Di luar mode Pages-only fungsi ini TIDAK clone apa pun: service      */
/* aplikasi adalah pemilik repo — bare yang hilang di sana berarti repo  */
/* memang tidak ada, dan clone dari dirinya sendiri hanya mengulang     */
/* 404. Kegagalan clone/fetch TIDAK PERNAH menggagalkan request:        */
/* pemanggil tetap menjawab 404 Pages yang lama (atau menyajikan mirror */
/* lama bila fetch gagal).                                              */
/* ------------------------------------------------------------------ */

const PAGES_MIRROR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function pagesMirrorSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pagesMirrorRmrf(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

/**
 * Pastikan bare repo ada di disk lokal (mirror dari service aplikasi
 * bila perlu). true = barePath ada dan siap dibaca; false = tidak ada
 * (pemanggil menjawab 404 seperti sebelumnya).
 */
export async function ensurePagesMirrorRepo(owner: string, repo: string, isOrg = false): Promise<boolean> {
  const barePath = repoDiskPath(owner, repo, isOrg);
  if (fs.existsSync(barePath)) {
    // Sudah ada di disk lokal. Di mode Pages-only, segarkan secara malas
    // bila TTL habis; di service aplikasi jangan sentuh apa pun.
    if (!config.pagesService) return true;
    const marker = `${barePath}.pages-fetch`;
    const ttlMs = Math.max(1, config.pagesMirrorTtlMinutes) * 60 * 1000;
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs < ttlMs) return true;
    } catch {
      /* marker belum ada -> fetch sekali di bawah */
    }
    const fetched = await runOk("git", ["--git-dir", barePath, "fetch", "--quiet", "--prune", "origin"]);
    // Throttle percobaan berikutnya apa pun hasilnya, supaya upstream
    // yang mati tidak di-fetch setiap request.
    try {
      fs.writeFileSync(marker, String(Date.now()));
    } catch {
      /* abaikan */
    }
    if (fetched.code !== 0) {
      // eslint-disable-next-line no-console
      console.error(`[pages-mirror] fetch gagal ${owner}/${repo}: ${fetched.stderr.split("\n")[0]}`);
    }
    return true;
  }
  // Belum ada di disk lokal, dan proses ini bukan service Pages-only:
  // jangan clone (lihat header di atas).
  if (!config.pagesService) return false;
  if (!PAGES_MIRROR_NAME_RE.test(owner) || !PAGES_MIRROR_NAME_RE.test(repo)) return false;
  const lockDir = `${barePath}.lock`;
  const tmpPath = `${barePath}.tmp-${process.pid}`;
  // Induk harus ada SEBELUM mkdir lock — mkdir tanpa recursive gagal
  // ENOENT bila direktori owner belum ada (volume Pages yang kosong).
  try {
    fs.mkdirSync(path.dirname(barePath), { recursive: true });
  } catch {
    return false;
  }
  let haveLock = false;
  try {
    fs.mkdirSync(lockDir);
    haveLock = true;
  } catch {
    haveLock = false;
  }
  if (!haveLock) {
    // Sudah dikunci proses lain: tunggu hasil clone-nya (maks ~30 dtk).
    // Kunci yang lebih tua dari 5 menit dianggap basi (proses mati).
    let lockAge = 0;
    try {
      lockAge = Date.now() - fs.statSync(lockDir).mtimeMs;
    } catch {
      lockAge = 0;
    }
    if (lockAge > 5 * 60 * 1000) {
      pagesMirrorRmrf(lockDir);
      try {
        fs.mkdirSync(lockDir);
        haveLock = true;
      } catch {
        haveLock = false;
      }
    }
    if (!haveLock) {
      for (let i = 0; i < 120; i++) {
        await pagesMirrorSleep(250);
        if (fs.existsSync(barePath)) return true;
      }
      return fs.existsSync(barePath);
    }
  }
  try {
    if (fs.existsSync(barePath)) return true; // dibuat saat menunggu lock
    fs.mkdirSync(path.dirname(barePath), { recursive: true });
    pagesMirrorRmrf(tmpPath);
    const url = `${config.pagesUpstream}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
    const clone = await runOk("git", ["clone", "--mirror", "--quiet", url, tmpPath], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (clone.code !== 0) {
      // eslint-disable-next-line no-console
      console.error(
        `[pages-mirror] clone gagal ${owner}/${repo} dari ${config.pagesUpstream}: ${(clone.stderr || "clone failed").split("\n")[0]}`,
      );
      pagesMirrorRmrf(tmpPath);
      return false;
    }
    fs.renameSync(tmpPath, barePath);
    try {
      fs.writeFileSync(`${barePath}.pages-fetch`, String(Date.now()));
    } catch {
      /* abaikan */
    }
    return true;
  } finally {
    pagesMirrorRmrf(lockDir);
  }
}

/** Absolute path of the compiled (or source) hook runner <name>.js/.ts. */
function hookRunnerPaths(name: string): { js: string | null; tsx: string | null } {
  const distJs = path.join(__dirname, `${name}.js`);
  const srcTs = path.join(__dirname, `${name}.ts`);
  return {
    js: fs.existsSync(distJs) ? distJs : null,
    tsx: fs.existsSync(srcTs) ? srcTs : null,
  };
}

/**
 * Directory holding the server-side git hooks, OUTSIDE any repository.
 * This VM's git wrapper quarantines a repo's own hooks/ directory and
 * strips non-allowlisted keys from repo config on every git invocation
 * (see /usr/bin/git), so hooks must live outside the repo and be
 * selected with caller config: core.hooksPath=<this dir> (passed via
 * GIT_CONFIG_PARAMETERS when spawning git http-backend, and via -c on
 * direct git calls that can trigger hooks). The hook itself is a
 * server-installed script; pushed content can never install a hook.
 */
export function sharedHooksDir(): string {
  return path.resolve(__dirname, "..", "..", "data", "hooks");
}

/** GIT_CONFIG_PARAMETERS value selecting the shared hooks + HTTP transport. */
export function gitServerConfigParams(): string {
  return `'core.hooksPath=${sharedHooksDir()}' 'http.receivepack=true' 'http.uploadpack=true'`;
}

/**
 * Install a shared hook script (idempotent). The hook delegates to the
 * compiled dist/<runner>.js (or tsx src/<runner>.ts in dev). A missing
 * runner makes the hook a no-op rather than a broken push.
 */
function ensureSharedHook(name: string, runnerFile: string, comment: string): string {
  const dir = sharedHooksDir();
  fs.mkdirSync(dir, { recursive: true });
  const { js, tsx } = hookRunnerPaths(runnerFile);
  const backendDir = path.resolve(__dirname, "..");
  const lines: string[] = ["#!/bin/sh", `# SB Git ${name} hook: ${comment}`];
  if (js) {
    lines.push(`exec node "${js}"`);
  } else if (tsx) {
    lines.push(`exec "${path.join(backendDir, "node_modules", ".bin", "tsx")}" "${tsx}"`);
  } else {
    lines.push("exit 0");
  }
  const hookPath = path.join(dir, name);
  const content = lines.join("\n") + "\n";
  if (!fs.existsSync(hookPath) || fs.readFileSync(hookPath, "utf8") !== content) {
    fs.writeFileSync(hookPath, content, { mode: 0o755 });
  }
  fs.chmodSync(hookPath, 0o755);
  return hookPath;
}

/**
 * Install the shared pre-receive hook (idempotent). The hook enforces
 * branch protection (from the DB, when the table exists) and blocks
 * pushes that introduce secrets (local-pattern scan). It delegates to
 * the compiled dist/git-hook.js (or tsx src/git-hook.ts in dev).
 */
export function ensureSharedPreReceiveHook(): string {
  return ensureSharedHook(
    "pre-receive",
    "git-hook",
    "branch protection + local-pattern secret scanning.",
  );
}

/**
 * Install the shared post-receive hook (idempotent, ronde 6). The hook
 * fires Actions triggers for the push (see src/git-actions-hook.ts):
 * `push` workflows + `pull_request` (synchronize) workflows for open
 * PRs on the pushed branch. It never fails a push — errors are remote
 * warnings and the hook exits 0.
 */
export function ensureSharedPostReceiveHook(): string {
  return ensureSharedHook(
    "post-receive",
    "git-actions-hook",
    "Actions triggers (push + pull_request synchronize).",
  );
}

/** Install both shared hooks (pre-receive + post-receive). */
export function ensureSharedHooks(): string[] {
  return [ensureSharedPreReceiveHook(), ensureSharedPostReceiveHook()];
}

/** Backwards-compatible alias: hooks are shared, not per-repo. */
export function installPreReceiveHook(_barePath: string): void {
  ensureSharedHooks();
}

/** Create a bare repo on disk with main as default branch. */
export async function createBareRepo(owner: string, repo: string, isOrg = false): Promise<string> {
  // Target pembuatan SELALU skema baru (newRepoDiskPath, bukan varian
  // resolving): repo org baru tidak boleh "jatuh" ke path lama hanya
  // karena ada direktori yatim di sana.
  const barePath = newRepoDiskPath(owner, repo, isOrg);
  fs.mkdirSync(path.dirname(barePath), { recursive: true });
  if (!fs.existsSync(barePath)) {
    await run("git", ["init", "--bare", "--initial-branch=main", barePath]);
  }
  // NOTE: http.receivepack / http.uploadpack are NOT written to repo
  // config: this VM's git wrapper strips non-allowlisted keys from repo
  // config. They are passed per-invocation instead (see
  // gitServerConfigParams(), used by the git http-backend spawn env).
  ensureSharedHooks();
  return barePath;
}

export async function deleteBareRepo(owner: string, repo: string, isOrg = false): Promise<void> {
  // Org: hapus kedua kandidat (baru + lama) supaya tidak ada yatim
  // dari skema lama yang tertinggal di disk.
  const candidates = isOrg
    ? [newRepoDiskPath(owner, repo, true), legacyRepoDiskPath(owner, repo)]
    : [legacyRepoDiskPath(owner, repo)];
  for (const barePath of candidates) {
    if (fs.existsSync(barePath)) {
      fs.rmSync(barePath, { recursive: true, force: true });
    }
  }
}

/** Resolve a ref (branch/tag/sha, default = default branch) to a full SHA. */
export async function resolveRef(
  barePath: string,
  ref: string | undefined,
  defaultBranch: string,
): Promise<string> {
  const want = ref || defaultBranch || "main";
  const candidates = [want, `refs/heads/${want}`, `refs/tags/${want}`];
  for (const c of candidates) {
    const r = await runOk("git", ["--git-dir", barePath, "rev-parse", "--verify", `${c}^{commit}`]);
    if (r.code === 0) return r.stdout.trim();
  }
  // Maybe it is already a full SHA.
  const r = await runOk("git", ["--git-dir", barePath, "rev-parse", "--verify", `${want}^{commit}`]);
  if (r.code === 0) return r.stdout.trim();
  throw new Error(`Unknown ref: ${want}`);
}

export async function headSha(barePath: string): Promise<string | null> {
  const r = await runOk("git", ["--git-dir", barePath, "rev-parse", "HEAD"]);
  if (r.code !== 0) return null;
  return r.stdout.trim();
}

export async function listBranches(barePath: string): Promise<Array<{ name: string; sha: string; is_default: boolean }>> {
  const r = await runOk("git", ["--git-dir", barePath, "for-each-ref", "--format=%(refname:short)%00%(objectname)", "refs/heads/"]);
  if (r.code !== 0) return [];
  const def = await runOk("git", ["--git-dir", barePath, "symbolic-ref", "--short", "HEAD"]);
  const defaultName = def.code === 0 ? def.stdout.trim() : "main";
  return r.stdout.trim().split("\n").filter(Boolean).map((line) => {
    const [name, sha] = line.split("\0");
    return { name, sha, is_default: name === defaultName };
  });
}

export async function listTags(barePath: string): Promise<Array<{ name: string; sha: string; message: string | null }>> {
  const r = await runOk("git", ["--git-dir", barePath, "for-each-ref", "--format=%(refname:short)%00%(objectname)%00%(subject)", "refs/tags/"]);
  if (r.code !== 0) return [];
  return r.stdout.trim().split("\n").filter(Boolean).map((line) => {
    const [name, sha, subject] = line.split("\0");
    return { name, sha, message: subject || null };
  });
}

export type LastCommit = {
  sha: string;
  message: string;
  author_name: string;
  date: string;
};

export type TreeEntry = {
  name: string;
  path: string;
  type: "blob" | "tree" | "commit";
  mode: string;
  sha: string;
  size: number | null;
  /** Commit terakhir yang menyentuh entri ini (ronde 5: halaman repo
   * gaya GitHub). Diisi listTreeWithLastCommits; listTree polos tidak
   * mengisinya. */
  last_commit?: LastCommit;
};

export async function listTree(barePath: string, sha: string, subPath: string): Promise<TreeEntry[]> {
  const treeRef = subPath ? `${sha}:${subPath}` : sha;
  const r = await runOk("git", ["--git-dir", barePath, "ls-tree", "-l", treeRef]);
  if (r.code !== 0) throw new Error(`Path not found: ${subPath || "/"}`);
  const entries: TreeEntry[] = [];
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    // "<mode> <type> <sha> <size|->\t<name>"
    const m = line.match(/^(\d+) (\w+) ([0-9a-f]+)\s+(\S+)\t(.*)$/);
    if (!m) continue;
    entries.push({
      mode: m[1],
      type: m[2] as TreeEntry["type"],
      sha: m[3],
      size: m[4] === "-" ? null : Number(m[4]),
      name: m[5],
      path: subPath ? `${subPath}/${m[5]}` : m[5],
    });
  }
  return entries;
}

/** Daftar semua file (blob) di bawah sebuah ref, rekursif — untuk "Go
 * to file" (pelompat nama file). Tanpa info commit; murah: satu
 * panggilan `git ls-tree -r`. */
export async function listTreeRecursive(barePath: string, sha: string): Promise<TreeEntry[]> {
  const r = await runOk("git", ["--git-dir", barePath, "ls-tree", "-r", "-l", sha]);
  if (r.code !== 0) throw new Error(`Ref not found: ${sha}`);
  const entries: TreeEntry[] = [];
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const m = line.match(/^(\d+) (\w+) ([0-9a-f]+)\s+(\S+)\t(.*)$/);
    if (!m) continue;
    entries.push({
      mode: m[1],
      type: m[2] as TreeEntry["type"],
      sha: m[3],
      size: m[4] === "-" ? null : Number(m[4]),
      name: m[5].split("/").pop() ?? m[5],
      path: m[5],
    });
  }
  return entries;
}

const LAST_COMMIT_FORMAT = "%H%x00%an%x00%aI%x00%s%x1e";

/** Parse satu baris format LAST_COMMIT_FORMAT menjadi LastCommit. */
function parseLastCommitLine(line: string): LastCommit | null {
  const f = line.split("\x00");
  if (f.length < 4 || !f[0]) return null;
  return { sha: f[0], author_name: f[1], date: f[2], message: f[3] };
}

/**
 * listTree + commit terakhir per entri (ronde 5, halaman repo gaya
 * GitHub). Satu panggilan `git log --name-only` gabungan (dibatasi
 * 1000 commit) memetakan file -> commit terbaru; entri yang belum
 * terpetakan (repo dengan histori lebih panjang dari batas) dilengkapi
 * satu `git log -1` per entri. Jauh lebih murah daripada N+1 untuk
 * semua entri, tapi tetap benar untuk entri lama.
 */
export async function listTreeWithLastCommits(
  barePath: string,
  sha: string,
  subPath: string,
): Promise<TreeEntry[]> {
  const entries = await listTree(barePath, sha, subPath);
  if (!entries.length) return entries;

  const byPath = new Map<string, LastCommit>();
  const logArgs = [
    "--git-dir", barePath, "log", `--format=${LAST_COMMIT_FORMAT}`,
    "--name-only", "-n", "1000", sha,
  ];
  if (subPath) logArgs.push("--", subPath);
  const logR = await runOk("git", logArgs);
  if (logR.code === 0) {
    for (const rec of logR.stdout.split("\x1e")) {
      const lines = rec.split("\n");
      const commit = parseLastCommitLine((lines[0] || "").trim());
      if (!commit) continue;
      for (const file of lines.slice(1)) {
        const f = file.trim();
        if (!f) continue;
        // Satu commit bisa menyentuh banyak file; yang pertama (paling
        // baru, karena git log urut terbaru dulu) yang menang.
        if (!byPath.has(f)) byPath.set(f, commit);
      }
    }
    for (const e of entries) {
      const direct = byPath.get(e.path);
      if (direct) { e.last_commit = direct; continue; }
      if (e.type === "tree") {
        // Direktori: commit terbaru dari file apa pun di bawahnya.
        let best: LastCommit | null = null;
        for (const [file, c] of byPath) {
          if (file.startsWith(e.path + "/")) { best = c; break; }
        }
        if (best) e.last_commit = best;
      }
    }
  }
  // Fallback untuk entri yang belum terpetakan (histori > 1000 commit
  // atau log gabungan gagal): satu git log -1 per entri.
  for (const e of entries) {
    if (e.last_commit) continue;
    const r = await runOk("git", [
      "--git-dir", barePath, "log", "-1", `--format=${LAST_COMMIT_FORMAT}`, sha, "--", e.path,
    ]);
    if (r.code !== 0) continue;
    const commit = parseLastCommitLine(r.stdout.replace(/\x1e/g, "").trim());
    if (commit) e.last_commit = commit;
  }
  return entries;
}

/** Deteksi lisensi dari isi file LICENSE/COPYING di sebuah ref.
 * Mengembalikan nama lisensi yang dikenali (MIT, Apache-2.0, GPL-3.0,
 * BSD-3-Clause, Unlicense) atau null bila tidak ada/tidak dikenali —
 * tidak pernah mengarang. */
export async function detectLicense(barePath: string, sha: string): Promise<string | null> {
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING", "LICENSE-MIT"]) {
    const r = await runOk("git", ["--git-dir", barePath, "show", `${sha}:${name}`]);
    if (r.code !== 0) continue;
    const text = r.stdout;
    if (/the unlicense/i.test(text)) return "Unlicense";
    if (/apache license/i.test(text)) return "Apache-2.0";
    if (/gnu general public license/i.test(text) && /version 3/i.test(text)) return "GPL-3.0";
    if (/gnu lesser general public license/i.test(text)) return "LGPL-3.0";
    if (/bsd 3-clause/i.test(text) || /redistribution and use in source and binary forms/i.test(text)) return "BSD-3-Clause";
    if (/mit license/i.test(text)) return "MIT";
    return null;
  }
  return null;
}

export async function readBlob(
  barePath: string,
  sha: string,
  filePath: string,
): Promise<{ content: Buffer; size: number; isBinary: boolean }> {
  const sizeR = await runOk("git", ["--git-dir", barePath, "cat-file", "-s", `${sha}:${filePath}`]);
  if (sizeR.code !== 0) throw new Error(`File not found: ${filePath}`);
  const size = Number(sizeR.stdout.trim());
  const content = await runBuffer("git", ["--git-dir", barePath, "show", `${sha}:${filePath}`]);
  const isBinary = content.includes(0);
  return { content, size, isBinary };
}

function runBuffer(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const { execFile } = require("child_process") as typeof import("child_process");
    execFile(cmd, args, { maxBuffer: 50 * 1024 * 1024, encoding: "buffer" }, (err, stdout) => {
      if (err) reject(new Error((err as Error).message));
      else resolve(stdout as unknown as Buffer);
    });
  });
}

export type CommitInfo = {
  sha: string;
  message: string;
  author_name: string;
  author_email: string;
  author_date: string;
  committer_name: string;
  committer_email: string;
  committer_date: string;
  parents: string[];
};

const LOG_FORMAT = "%H%x00%P%x00%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%B%x1e";

export async function listCommits(
  barePath: string,
  sha: string,
  opts: { path?: string; author?: string; limit?: number; before?: string } = {},
): Promise<CommitInfo[]> {
  const args = ["--git-dir", barePath, "log", `--format=${LOG_FORMAT}`, "--date=iso-strict", `-n`, String(opts.limit || 30), sha];
  if (opts.path) args.push("--", opts.path);
  if (opts.author) args.splice(args.indexOf(sha) + 1, 0, `--author=${opts.author}`);
  if (opts.before) args.push(`--before=${opts.before}`);
  const r = await runOk("git", args);
  if (r.code !== 0) return [];
  return parseLog(r.stdout);
}

export function parseLog(out: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const rec of out.split("\x1e")) {
    const t = rec.trim();
    if (!t) continue;
    const f = t.split("\x00");
    if (f.length < 9) continue;
    commits.push({
      sha: f[0],
      parents: f[1] ? f[1].split(" ").filter(Boolean) : [],
      author_name: f[2],
      author_email: f[3],
      author_date: f[4],
      committer_name: f[5],
      committer_email: f[6],
      committer_date: f[7],
      message: (f[8] || "").trim(),
    });
  }
  return commits;
}

export async function commitDiff(barePath: string, sha: string): Promise<{ commit: CommitInfo | null; diff: string; stats: string }> {
  const logR = await runOk("git", ["--git-dir", barePath, "log", "-1", `--format=${LOG_FORMAT}`, "--date=iso-strict", sha]);
  const commit = logR.code === 0 ? parseLog(logR.stdout)[0] || null : null;
  const diffR = await runOk("git", ["--git-dir", barePath, "show", "--format=", "--patch", "--no-color", sha]);
  const statR = await runOk("git", ["--git-dir", barePath, "show", "--format=", "--stat", sha]);
  return { commit, diff: diffR.stdout, stats: statR.stdout };
}

export async function blameFile(
  barePath: string,
  sha: string,
  filePath: string,
): Promise<Array<{ line: number; sha: string; author: string; date: string; content: string }>> {
  const r = await runOk("git", [
    "--git-dir", barePath, "blame", "--porcelain", "--line-porcelain", sha, "--", filePath,
  ]);
  if (r.code !== 0) throw new Error(`Cannot blame file: ${filePath}`);
  const lines: Array<{ line: number; sha: string; author: string; date: string; content: string }> = [];
  const blocks = r.stdout.split("\n");
  let cur: { sha: string; author: string; date: string } = { sha: "", author: "", date: "" };
  let lineNo = 0;
  for (const line of blocks) {
    if (/^[0-9a-f]{40} \d+ \d+/.test(line)) {
      cur = { sha: line.split(" ")[0], author: "", date: "" };
    } else if (line.startsWith("author ")) {
      cur.author = line.slice(7);
    } else if (line.startsWith("author-time ")) {
      cur.date = new Date(Number(line.slice(12)) * 1000).toISOString();
    } else if (line.startsWith("\t")) {
      lineNo++;
      lines.push({ line: lineNo, sha: cur.sha, author: cur.author, date: cur.date, content: line.slice(1) });
    }
  }
  return lines;
}

export async function compareRefs(
  barePath: string,
  base: string,
  head: string,
): Promise<{ base_sha: string; head_sha: string; merge_base: string | null; ahead: number; behind: number; diff: string; files: Array<{ path: string; status: string; additions: number; deletions: number }> }> {
  const baseSha = await resolveRef(barePath, base, "main");
  const headSha = await resolveRef(barePath, head, "main");
  const mbR = await runOk("git", ["--git-dir", barePath, "merge-base", baseSha, headSha]);
  const mergeBase = mbR.code === 0 ? mbR.stdout.trim() : null;
  const aheadR = await runOk("git", ["--git-dir", barePath, "rev-list", "--count", mergeBase ? `${mergeBase}..${headSha}` : headSha]);
  const behindR = await runOk("git", ["--git-dir", barePath, "rev-list", "--count", mergeBase ? `${mergeBase}..${baseSha}` : baseSha]);
  const diffR = await runOk("git", ["--git-dir", barePath, "diff", "--no-color", mergeBase || baseSha, headSha]);
  const numR = await runOk("git", ["--git-dir", barePath, "diff", "--numstat", mergeBase || baseSha, headSha]);
  const statusR = await runOk("git", ["--git-dir", barePath, "diff", "--name-status", mergeBase || baseSha, headSha]);
  const statusMap = new Map<string, string>();
  for (const l of statusR.stdout.split("\n").filter(Boolean)) {
    const [st, ...rest] = l.split("\t");
    statusMap.set(rest.join("\t"), st);
  }
  const files = numR.stdout.split("\n").filter(Boolean).map((l) => {
    const [a, d, p] = l.split("\t");
    return {
      path: p,
      status: statusMap.get(p) || "M",
      additions: a === "-" ? 0 : Number(a),
      deletions: d === "-" ? 0 : Number(d),
    };
  });
  return {
    base_sha: baseSha,
    head_sha: headSha,
    merge_base: mergeBase,
    ahead: Number(aheadR.stdout.trim() || 0),
    behind: Number(behindR.stdout.trim() || 0),
    diff: diffR.stdout,
    files,
  };
}

/** Languages by file extension, from the tree of a ref. */
const EXT_LANG: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript",
  py: "Python", rb: "Ruby", go: "Go", rs: "Rust", java: "Java", kt: "Kotlin",
  cs: "C#", cpp: "C++", c: "C", h: "C", hpp: "C++", php: "PHP", swift: "Swift",
  sh: "Shell", html: "HTML", css: "CSS", scss: "SCSS", sql: "SQL", lua: "Lua",
  md: "Markdown", json: "JSON", yml: "YAML", yaml: "YAML", xml: "XML",
  dart: "Dart", ex: "Elixir", erl: "Erlang", hs: "Haskell", ml: "OCaml",
  vue: "Vue", svelte: "Svelte", pl: "Perl", r: "R", scala: "Scala",
};

export async function languagesForRef(
  barePath: string,
  sha: string,
): Promise<Record<string, number>> {
  const r = await runOk("git", ["--git-dir", barePath, "ls-tree", "-r", "--name-only", sha]);
  if (r.code !== 0) return {};
  const counts: Record<string, number> = {};
  for (const f of r.stdout.split("\n").filter(Boolean)) {
    const ext = f.split(".").pop()?.toLowerCase() || "";
    const lang = EXT_LANG[ext];
    if (lang) counts[lang] = (counts[lang] || 0) + 1;
  }
  return counts;
}

/* ------------------------------------------------------------------ */
/* Plumbing commits (initial commit, web file edits)                   */
/* ------------------------------------------------------------------ */

export type FileOp = { path: string; content: string | Buffer | null; mode: "create" | "update" | "delete" };

/**
 * Apply file operations as one commit on top of `baseSha` (or an empty
 * tree when baseSha is null) using git plumbing in a temp index, then
 * move the branch ref. Returns the new commit SHA.
 */
export async function commitFilesPlumbing(
  barePath: string,
  opts: {
    baseSha: string | null;
    branch: string;
    files: FileOp[];
    message: string;
    authorName: string;
    authorEmail: string;
  },
): Promise<string> {
  const gitDir = barePath;
  const tmpIndex = path.join(
    require("os").tmpdir(),
    `sbgit-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex, GIT_DIR: gitDir };
  try {
    if (opts.baseSha) {
      await run("git", ["read-tree", opts.baseSha], { env });
    } else {
      await run("git", ["read-tree", "--empty"], { env });
    }
    for (const f of opts.files) {
      if (f.mode === "delete" || f.content === null) {
        await runOk("git", ["rm", "--cached", "--ignore-unmatch", "--", f.path], { env });
      } else {
        const hash = (await run("git", ["hash-object", "-w", "--stdin"], { env, input: f.content })).trim();
        await run("git", ["update-index", "--add", "--cacheinfo", "100644", hash, f.path], { env });
      }
    }
    const tree = (await run("git", ["write-tree"], { env })).trim();
    // NOTE: git commit-tree has NO --author flag (that is commit-only).
    // Author/committer come from the environment below.
    const commitArgs = ["commit-tree", tree, "-m", opts.message];
    if (opts.baseSha) commitArgs.push("-p", opts.baseSha);
    const commitSha = (await run("git", commitArgs, {
      env: {
        ...env,
        GIT_AUTHOR_NAME: opts.authorName,
        GIT_AUTHOR_EMAIL: opts.authorEmail,
        GIT_COMMITTER_NAME: opts.authorName,
        GIT_COMMITTER_EMAIL: opts.authorEmail,
      },
    })).trim();
    await run("git", ["update-ref", `refs/heads/${opts.branch}`, commitSha], { env });
    return commitSha;
  } finally {
    try { fs.unlinkSync(tmpIndex); } catch { /* ignore */ }
  }
}

/** Create an initial commit (README / .gitignore / LICENSE) on main. */
export async function initialCommit(
  barePath: string,
  files: FileOp[],
  authorName: string,
  authorEmail: string,
): Promise<string> {
  return commitFilesPlumbing(barePath, {
    baseSha: null,
    branch: "main",
    files,
    message: "Initial commit",
    authorName,
    authorEmail,
  });
}

export const GITIGNORE_TEMPLATES: Record<string, string> = {
  Node: "node_modules/\ndist/\n.env\n*.log\n",
  Python: "__pycache__/\n*.py[cod]\n.venv/\nvenv/\n.env\n",
  Go: "bin/\n*.exe\n",
  Java: "target/\n*.class\n.idea/\n",
  Rust: "target/\nCargo.lock\n",
  Generic: ".DS_Store\n*.log\n.env\n",
};

export const LICENSE_TEXTS: Record<string, (year: string, holder: string) => string> = {
  MIT: (year: string, holder: string) =>
    `MIT License\n\nCopyright (c) ${year} ${holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n`,
  "Apache-2.0": (year: string, holder: string) =>
    `Apache License\n                           Version 2.0, January 2004\n                        http://www.apache.org/licenses/\n\n   Copyright ${year} ${holder}\n\n   Licensed under the Apache License, Version 2.0 (the "License");\n   you may not use this file except in compliance with the License.\n   You may obtain a copy of the License at\n\n       http://www.apache.org/licenses/LICENSE-2.0\n\n   Unless required by applicable law or agreed to in writing, software\n   distributed under the License is distributed on an "AS IS" BASIS,\n   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n   See the License for the specific language governing permissions and\n   limitations under the License.\n`,
};

/* ------------------------------------------------------------------ */
/* Verifikasi tanda tangan commit GPG — badge "Verified" (T-8)         */
/* ------------------------------------------------------------------ */

export type CommitSignatureStatus = "verified" | "unverified" | "unsigned";

export interface CommitVerification {
  status: CommitSignatureStatus;
  /** Fingerprint kunci penanda tangan (40-hex), bila ada tanda tangan. */
  fingerprint: string | null;
  /** Nama penanda tangan dari tanda tangan, bila ada. */
  signer: string | null;
  /** Diisi bila verifikasi tidak bisa jalan (mis. gpg tidak ada). */
  error?: string;
}

/** SHA commit valid: 40-hex (SHA-1) atau 64-hex (SHA-256). Dipakai
 *  untuk sanitize SEBELUM sha diteruskan ke `git`/`gpg` — argumen
 *  selalu lewat execFile (tanpa shell), tapi pola ini menutup juga
 *  opsi git yang diawali `-`. */
export function isValidCommitSha(sha: string): boolean {
  return /^[0-9a-f]{40}$/.test(sha) || /^[0-9a-f]{64}$/.test(sha);
}

/** Email author sebuah commit (untuk mencocokkan pemilik kunci GPG). */
export async function getCommitAuthorEmail(barePath: string, sha: string): Promise<string | null> {
  if (!isValidCommitSha(sha)) throw new Error(`Invalid commit SHA: ${sha}`);
  const r = await runOk("git", ["--git-dir", barePath, "log", "-1", "--format=%ae", sha]);
  if (r.code !== 0) throw new Error(`Unknown commit: ${sha}`);
  return r.stdout.trim() || null;
}

/**
 * Verifikasi tanda tangan GPG sebuah commit.
 *
 * `keyTexts` = kunci publik PGP (armored) yang TERDAFTAR pada pemilik
 * commit (dari tabel gpg_keys). Kunci-kunci itu diimpor ke GNUPGHOME
 * sementara yang dibuat khusus untuk panggilan ini, lalu git
 * memverifikasi dengan keyring itu saja — kunci di keyring sistem
 * server TIDAK ikut dihitung, dan keyring sementara selalu dibersihkan.
 *
 * Status:
 *   - "unsigned"   — commit tidak bertanda tangan (%G? = N)
 *   - "verified"   — tanda tangan bagus SECARA KRIPTOGRAFI dari kunci
 *                    yang terdaftar pada pemilik commit: `git
 *                    verify-commit` keluar 0 dengan keyring yang hanya
 *                    berisi kunci-kunci terdaftar itu. (Catatan: %G? =
 *                    "G" saja TIDAK cukup — kunci impor segar tanpa
 *                    trust dilaporkan git sebagai "U" (good signature,
 *                    unknown validity) walau signaturenya sah; GitHub
 *                    pun tidak memakai trust keyring lokal, melainkan
 *                    "apakah kunci ini terdaftar pada user itu".)
 *   - "unverified" — ada tanda tangan tapi rusak / kunci tak dikenal /
 *                    kedaluwarsa / dicabut, atau gpg tidak tersedia
 */
export async function verifyCommitSignature(
  barePath: string,
  sha: string,
  keyTexts: string[],
): Promise<CommitVerification> {
  if (!isValidCommitSha(sha)) throw new Error(`Invalid commit SHA: ${sha}`);
  const gpgCheck = await runOk("gpg", ["--version"]);
  if (gpgCheck.code !== 0) {
    return {
      status: "unverified",
      fingerprint: null,
      signer: null,
      error: "gpg binary not available on this server",
    };
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-gpg-verify-"));
  try {
    fs.chmodSync(home, 0o700);
    for (let i = 0; i < keyTexts.length; i++) {
      const keyFile = path.join(home, `key-${i}.asc`);
      fs.writeFileSync(keyFile, keyTexts[i], { mode: 0o600 });
      // Kunci rusak diabaikan: keyring boleh kosong, hasilnya nanti
      // "unverified" (bukan error) untuk commit bertanda tangan.
      await runOk("gpg", ["--batch", "--yes", "--homedir", home, "--import", keyFile]);
      try { fs.unlinkSync(keyFile); } catch { /* ignore */ }
    }
    const env = { ...process.env, GNUPGHOME: home };
    // %G? = G/B/U/E/X/Y/R/N, %GF = fingerprint kunci penanda tangan,
    // %GS = nama penanda tangan. Satu panggilan git; gpg dipanggil git
    // di balik layar (jalur verifikasi yang sama dengan verify-commit).
    const r = await runOk("git", ["--git-dir", barePath, "log", "-1", "--format=%G?%x00%GF%x00%GS", sha], { env });
    if (r.code !== 0) throw new Error(`Unknown commit: ${sha}`);
    const fields = (r.stdout.split("\n")[0] || "").split("\x00");
    const flag = (fields[0] || "").trim();
    const fingerprint = (fields[1] || "").trim() || null;
    const signer = (fields[2] || "").trim() || null;
    if (flag === "N" || flag === "") {
      return { status: "unsigned", fingerprint: null, signer: null };
    }
    // Ada tanda tangan. "Verified" = verify-commit keluar 0: gpg
    // berhasil memverifikasi signature memakai kunci dari keyring
    // sementara — yang isinya HANYA kunci terdaftar pemilik commit.
    // Kunci tak terdaftar / tak ada di keyring -> gpg gagal ("No
    // public key") -> rc != 0 -> unverified. %G? sengaja TIDAK dipakai
    // sebagai syarat: "U" (kunci terdaftar tapi belum di-trust) adalah
    // verified di model GitHub, sementara "G" butuh trust lokal yang
    // tidak relevan di sini.
    if (fingerprint) {
      const v = await runOk("git", ["--git-dir", barePath, "verify-commit", sha], { env });
      if (v.code === 0) return { status: "verified", fingerprint, signer };
    }
    return { status: "unverified", fingerprint, signer };
  } finally {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
