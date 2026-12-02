import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { config } from "./env";

/**
 * Git LFS — Batch API ala GitHub (Tim SB Git Parity, N-11).
 *
 * Cakupan: Batch API (upload/download/verify, transfer "basic"),
 * penyimpanan objek content-addressable by OID SHA-256, dan Lock API.
 * TIDAK ada dependensi baru: hanya built-in Node (crypto, fs, http).
 *
 * Penyimpanan: <LFS_DIR>/<repoId>/<oid[0:2]>/<oid[2:4]>/<oid>
 * (LFS_DIR default: <data>/lfs, sejajar dengan <data>/repos).
 * Kunci LFS disimpan di file pointer git biasa (`version
 * https://git-lfs.github.com/spec/v1`); server menyimpan pointer itu
 * sebagai blob git normal — objek besarnya hanya lewat Batch API.
 *
 * Batas (didokumentasikan di docs/lfs.md):
 *   - per objek: 2 GiB (paritas GitHub: file LFS maks 2 GB)
 *   - total per repo: 10 GiB
 *   - per permintaan batch: 1000 objek
 *
 * Yang SENGAJA tidak ada di sini: penolakan push blob besar
 * non-pointer — itu hidup di pre-receive hook (src/git-hook.ts,
 * di luar berkas yang boleh disentuh tim ini); lihat docs/lfs.md.
 */

export const LFS_POINTER_VERSION = "https://git-lfs.github.com/spec/v1";
export const LFS_MAX_OBJECT_SIZE = 2 * 1024 * 1024 * 1024; // 2 GiB
export const LFS_MAX_REPO_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
export const LFS_MAX_BATCH_OBJECTS = 1000;
export const LFS_LOCK_MAX_PATH = 1024;

/** OID LFS adalah SHA-256 heksadesimal (64 karakter, huruf kecil). */
export function isValidOid(oid: string): boolean {
  return /^[0-9a-f]{64}$/.test(oid);
}

/** ID repo dipakai sebagai nama direktori — tolak apa pun yang bisa
 *  keluar dari lfsRootDir (traversal). UUID DB lolos pola ini. */
export function isSafeRepoId(repoId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(repoId);
}

export function lfsRootDir(): string {
  if (process.env.LFS_DIR) return path.resolve(process.env.LFS_DIR);
  return path.resolve(config.reposDir, "..", "lfs");
}

export function lfsRepoDir(repoId: string): string {
  if (!isSafeRepoId(repoId)) throw new Error(`Invalid repo id for LFS storage: ${repoId}`);
  return path.join(lfsRootDir(), repoId);
}

export function lfsObjectPath(repoId: string, oid: string): string {
  if (!isValidOid(oid)) throw new Error(`Invalid LFS oid: ${oid}`);
  return path.join(lfsRepoDir(repoId), oid.slice(0, 2), oid.slice(2, 4), oid);
}

/** Direktori sementara upload (di bawah lfsRootDir, bukan /tmp — agar
 *  rename() ke lokasi akhir tidak lintas filesystem). */
export function lfsTmpDir(): string {
  const dir = path.join(lfsRootDir(), ".tmp");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function lfsObjectExists(repoId: string, oid: string): Promise<boolean> {
  try {
    await fs.promises.stat(lfsObjectPath(repoId, oid));
    return true;
  } catch {
    return false;
  }
}

export async function lfsObjectSize(repoId: string, oid: string): Promise<number | null> {
  try {
    const st = await fs.promises.stat(lfsObjectPath(repoId, oid));
    return st.size;
  } catch {
    return null;
  }
}

/** Total byte semua objek LFS milik satu repo (untuk kuota). */
export async function lfsRepoUsageBytes(repoId: string): Promise<number> {
  const dir = lfsRepoDir(repoId);
  let total = 0;
  async function walk(d: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name !== "locks.json") {
        try {
          total += (await fs.promises.stat(p)).size;
        } catch {
          /* file hilang di tengah jalan — abaikan */
        }
      }
    }
  }
  await walk(dir);
  return total;
}

export function assertObjectSizeOk(size: number): void {
  if (!Number.isFinite(size) || size < 0) throw new Error("Invalid object size");
  if (size > LFS_MAX_OBJECT_SIZE) {
    throw new Error(
      `Object exceeds the per-object LFS limit of ${LFS_MAX_OBJECT_SIZE} bytes (2 GiB)`,
    );
  }
}

/**
 * Pindahkan file sementara (sudah terverifikasi hash-nya oleh pemanggil
 * atau oleh lfsStoreObject) ke lokasi content-addressable. Atomic:
 * rename() dalam filesystem yang sama.
 */
export async function lfsMoveIntoPlace(repoId: string, oid: string, tmpPath: string): Promise<void> {
  const dest = lfsObjectPath(repoId, oid);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await fs.promises.rename(tmpPath, dest);
}

/** Simpan Buffer sebagai objek LFS (dipakai tes + jalur non-streaming). */
export async function lfsStoreObject(repoId: string, oid: string, data: Buffer): Promise<number> {
  assertObjectSizeOk(data.length);
  const actual = crypto.createHash("sha256").update(data).digest("hex");
  if (actual !== oid) throw new Error(`OID mismatch: content hashes to ${actual}, expected ${oid}`);
  const tmp = path.join(
    lfsTmpDir(),
    `obj-${repoId}-${oid}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.promises.writeFile(tmp, data, { mode: 0o600 });
  try {
    await lfsMoveIntoPlace(repoId, oid, tmp);
  } catch (err) {
    try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    throw err;
  }
  return data.length;
}

/* ------------------------------------------------------------------ */
/* Pointer file                                                        */
/* ------------------------------------------------------------------ */

/** Parse pointer LFS (`version …/spec/v1`, `oid sha256:<hex>`, `size N`). */
export function parseLfsPointer(text: string): { oid: string; size: number } | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== `version ${LFS_POINTER_VERSION}`) return null;
  let oid: string | null = null;
  let size: number | null = null;
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const om = line.match(/^oid sha256:([0-9a-f]{64})$/);
    if (om) { oid = om[1]; continue; }
    const sm = line.match(/^size (\d+)$/);
    if (sm) { size = Number(sm[1]); continue; }
    return null; // baris tak dikenal — bukan pointer valid
  }
  if (!oid || size === null) return null;
  return { oid, size };
}

export function formatLfsPointer(oid: string, size: number): string {
  if (!isValidOid(oid)) throw new Error(`Invalid LFS oid: ${oid}`);
  if (!Number.isInteger(size) || size < 0) throw new Error(`Invalid LFS size: ${size}`);
  return `version ${LFS_POINTER_VERSION}\noid sha256:${oid}\nsize ${size}\n`;
}

/** Cek cepat: apakah isi (Buffer/string) ini pointer LFS? */
export function isLfsPointerText(content: Buffer | string): boolean {
  const head = (typeof content === "string" ? content : content.toString("utf8", 0, 128)).replace(/\r\n/g, "\n");
  return head.startsWith(`version ${LFS_POINTER_VERSION}\n`);
}

/* ------------------------------------------------------------------ */
/* Lock API (disimpan sebagai JSON per repo — tanpa migrasi DB)         */
/* ------------------------------------------------------------------ */

export interface LfsLock {
  id: string;
  path: string;
  owner: { name: string };
  locked_at: string;
  ref?: string;
}

export function isValidLockPath(p: string): boolean {
  if (!p || p.length > LFS_LOCK_MAX_PATH) return false;
  if (p.startsWith("/") || p.endsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  if (p.split("/").includes("..") || p.split("/").includes(".")) return false;
  return true;
}

function locksFilePath(repoId: string): string {
  return path.join(lfsRepoDir(repoId), "locks.json");
}

export async function loadLocks(repoId: string): Promise<LfsLock[]> {
  try {
    const raw = await fs.promises.readFile(locksFilePath(repoId), "utf8");
    const parsed = JSON.parse(raw) as { locks?: LfsLock[] };
    if (!Array.isArray(parsed.locks)) return [];
    return parsed.locks.filter((l) => l && typeof l.id === "string" && typeof l.path === "string");
  } catch {
    return [];
  }
}

async function saveLocks(repoId: string, locks: LfsLock[]): Promise<void> {
  const dir = lfsRepoDir(repoId);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `locks.json.tmp-${process.pid}-${Date.now()}`);
  await fs.promises.writeFile(tmp, JSON.stringify({ locks }, null, 2), { mode: 0o600 });
  await fs.promises.rename(tmp, locksFilePath(repoId));
}

export async function listLocks(
  repoId: string,
  filter: { path?: string; id?: string } = {},
): Promise<LfsLock[]> {
  const locks = await loadLocks(repoId);
  return locks.filter(
    (l) =>
      (filter.path === undefined || l.path === filter.path) &&
      (filter.id === undefined || l.id === filter.id),
  );
}

/** Buat lock; melempar Error("lock exists") bila path sudah terkunci
 *  (di ref yang sama — lock tanpa ref dianggap mengunci semua ref). */
export async function createLock(
  repoId: string,
  opts: { path: string; ownerName: string; ref?: string },
): Promise<LfsLock> {
  if (!isValidLockPath(opts.path)) throw new Error(`Invalid lock path: ${opts.path}`);
  const locks = await loadLocks(repoId);
  const clash = locks.find(
    (l) => l.path === opts.path && (!l.ref || !opts.ref || l.ref === opts.ref),
  );
  if (clash) {
    const err = new Error(`Path ${opts.path} is already locked by ${clash.owner.name}`) as Error & { code?: string };
    err.code = "LOCK_EXISTS";
    throw err;
  }
  const lock: LfsLock = {
    id: crypto.randomUUID(),
    path: opts.path,
    owner: { name: opts.ownerName },
    locked_at: new Date().toISOString(),
    ...(opts.ref ? { ref: opts.ref } : {}),
  };
  locks.push(lock);
  await saveLocks(repoId, locks);
  return lock;
}

/**
 * Hapus lock. Pemilik lock boleh menghapus; orang lain hanya dengan
 * force=true. Mengembalikan lock yang dihapus, atau null bila tidak ada.
 */
export async function unlockLock(
  repoId: string,
  id: string,
  opts: { requesterName: string; force?: boolean },
): Promise<LfsLock | null> {
  const locks = await loadLocks(repoId);
  const idx = locks.findIndex((l) => l.id === id);
  if (idx === -1) return null;
  const lock = locks[idx];
  if (lock.owner.name !== opts.requesterName && !opts.force) {
    const err = new Error(`Lock ${id} is owned by ${lock.owner.name}`) as Error & { code?: string };
    err.code = "LOCK_NOT_OWNER";
    throw err;
  }
  locks.splice(idx, 1);
  await saveLocks(repoId, locks);
  return lock;
}

/** Verify ala git-lfs: lock milik peminta vs milik orang lain. */
export async function verifyLocks(
  repoId: string,
  opts: { requesterName: string; ref?: string },
): Promise<{ ours: LfsLock[]; theirs: LfsLock[] }> {
  const locks = await loadLocks(repoId);
  const scoped = opts.ref ? locks.filter((l) => !l.ref || l.ref === opts.ref) : locks;
  return {
    ours: scoped.filter((l) => l.owner.name === opts.requesterName),
    theirs: scoped.filter((l) => l.owner.name !== opts.requesterName),
  };
}
