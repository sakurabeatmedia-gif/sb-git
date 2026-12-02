/**
 * SB Git — tests/lfs.test.ts (Tim SB Git Parity, N-11)
 *
 * Helper Git LFS di backend/src/lfs.ts: pointer file, penyimpanan
 * objek content-addressable, kuota, dan Lock API.
 *
 * Dijalankan:  cd backend
 *   ADMIN_JWT_SECRET=<redacted> \
 *   LFS_DIR=/tmp/sbgit-lfs-test-$$/lfs \
 *   npx tsx tests/lfs.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres dan TANPA git-lfs CLI: semua di sini fungsi murni +
 * filesystem sementara. Alur HTTP Batch API diuji di lfs-e2e.test.ts.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  LFS_MAX_OBJECT_SIZE,
  LFS_MAX_REPO_BYTES,
  assertObjectSizeOk,
  createLock,
  formatLfsPointer,
  isLfsPointerText,
  isValidLockPath,
  isValidOid,
  lfsMoveIntoPlace,
  lfsObjectExists,
  lfsObjectPath,
  lfsObjectSize,
  lfsRepoUsageBytes,
  lfsStoreObject,
  listLocks,
  parseLfsPointer,
  unlockLock,
  verifyLocks,
} from "../src/lfs";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-lfs-unit-"));
  process.env.LFS_DIR = path.join(tmp, "lfs");
  const repoId = "11111111-2222-3333-4444-555555555555";

  // --- pointer file ---
  const data = Buffer.from("hello lfs world\n".repeat(100));
  const oid = crypto.createHash("sha256").update(data).digest("hex");
  const pointer = formatLfsPointer(oid, data.length);
  check("pointer: format 3 baris", pointer === `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${data.length}\n`);
  const parsed = parseLfsPointer(pointer);
  check("pointer: parse round-trip", parsed?.oid === oid && parsed?.size === data.length);
  check("pointer: isLfsPointerText true", isLfsPointerText(pointer) && isLfsPointerText(Buffer.from(pointer)));
  check("pointer: parse tolak versi salah", parseLfsPointer(pointer.replace("spec/v1", "spec/v2")) === null);
  check("pointer: parse tolak oid pendek", parseLfsPointer(pointer.replace(oid, oid.slice(0, 32))) === null);
  check("pointer: parse tolak tanpa size", parseLfsPointer(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\n`) === null);
  check("pointer: parse tolak baris asing", parseLfsPointer(pointer + "extra: 1\n") === null);
  check("pointer: isLfsPointerText tolak teks biasa", !isLfsPointerText("hello world\n"));
  check("oid: valid 64-hex", isValidOid(oid) && !isValidOid(oid.toUpperCase()) && !isValidOid("zz" + oid.slice(2)) && !isValidOid(oid.slice(0, 40)));

  // --- penyimpanan objek ---
  check("store: objek belum ada", !(await lfsObjectExists(repoId, oid)));
  const stored = await lfsStoreObject(repoId, oid, data);
  check("store: ukuran kembali benar", stored === data.length);
  check("store: objek ada + ukuran benar", (await lfsObjectExists(repoId, oid)) && (await lfsObjectSize(repoId, oid)) === data.length);
  const onDisk = fs.readFileSync(lfsObjectPath(repoId, oid));
  check("store: isi di disk sama", onDisk.equals(data));
  check("store: path ter-shard oid[0:2]/oid[2:4]", lfsObjectPath(repoId, oid).includes(path.join(oid.slice(0, 2), oid.slice(2, 4))));
  let mismatch = false;
  try {
    await lfsStoreObject(repoId, "0".repeat(64), data);
  } catch {
    mismatch = true;
  }
  check("store: tolak hash tidak cocok oid", mismatch);
  check("store: objek hilang -> size null", (await lfsObjectSize(repoId, "a".repeat(64))) === null);
  let badPath = false;
  try {
    lfsObjectPath("../escape", oid);
  } catch {
    badPath = true;
  }
  check("store: tolak repoId traversal", badPath);
  let badOid = false;
  try {
    lfsObjectPath(repoId, "../../etc/passwd");
  } catch {
    badOid = true;
  }
  check("store: tolak oid traversal", badOid);

  // --- kuota / batas ---
  const usage = await lfsRepoUsageBytes(repoId);
  check("kuota: usage = ukuran objek", usage === data.length, `dapat ${usage}`);
  check("kuota: repo kosong = 0", (await lfsRepoUsageBytes("99999999-8888-7777-6666-555555555555")) === 0);
  let over = false;
  try {
    assertObjectSizeOk(LFS_MAX_OBJECT_SIZE + 1);
  } catch {
    over = true;
  }
  check("batas: objek > 2 GiB ditolak", over);
  check("batas: objek = 2 GiB lolos cek", (() => { try { assertObjectSizeOk(LFS_MAX_OBJECT_SIZE); return true; } catch { return false; } })());
  check("batas: konstanta terdokumentasi", LFS_MAX_OBJECT_SIZE === 2 * 1024 * 1024 * 1024 && LFS_MAX_REPO_BYTES === 10 * 1024 * 1024 * 1024);

  // --- move-into-place (jalur upload streaming) ---
  const data2 = Buffer.from("second object");
  const oid2 = crypto.createHash("sha256").update(data2).digest("hex");
  const tmpFile = path.join(tmp, "upload.tmp");
  fs.writeFileSync(tmpFile, data2);
  await lfsMoveIntoPlace(repoId, oid2, tmpFile);
  check("move: file pindah ke lokasi objek", (await lfsObjectExists(repoId, oid2)) && !fs.existsSync(tmpFile));

  // --- locks ---
  check("lock path: valid", isValidLockPath("assets/big.bin") && isValidLockPath("a/b/c.txt"));
  check("lock path: tolak traversal/absolut", !isValidLockPath("../x") && !isValidLockPath("/abs") && !isValidLockPath("a/../b") && !isValidLockPath(""));
  const lock = await createLock(repoId, { path: "assets/big.bin", ownerName: "alice" });
  check("lock: dibuat dengan id + locked_at", !!lock.id && !!lock.locked_at && lock.owner.name === "alice");
  check("lock: list menemukan 1", (await listLocks(repoId)).length === 1);
  check("lock: list filter path", (await listLocks(repoId, { path: "assets/big.bin" })).length === 1);
  check("lock: list filter path lain kosong", (await listLocks(repoId, { path: "nope.txt" })).length === 0);
  let dup = false;
  try {
    await createLock(repoId, { path: "assets/big.bin", ownerName: "bob" });
  } catch (e) {
    dup = (e as { code?: string }).code === "LOCK_EXISTS";
  }
  check("lock: duplikat ditolak LOCK_EXISTS", dup);
  let notOwner = false;
  try {
    await unlockLock(repoId, lock.id, { requesterName: "bob" });
  } catch (e) {
    notOwner = (e as { code?: string }).code === "LOCK_NOT_OWNER";
  }
  check("lock: bukan pemilik tanpa force ditolak", notOwner);
  const lock2 = await createLock(repoId, { path: "assets/other.bin", ownerName: "bob" });
  const verified = await verifyLocks(repoId, { requesterName: "alice" });
  check("lock: verify pisah ours/theirs", verified.ours.length === 1 && verified.theirs.length === 1);
  const forced = await unlockLock(repoId, lock.id, { requesterName: "bob", force: true });
  check("lock: force unlock oleh orang lain bisa", forced?.id === lock.id);
  const removed = await unlockLock(repoId, lock2.id, { requesterName: "bob" });
  check("lock: pemilik bisa unlock", removed?.id === lock2.id);
  check("lock: list kosong setelah unlock", (await listLocks(repoId)).length === 0);
  check("lock: unlock id tak ada -> null", (await unlockLock(repoId, "tidak-ada", { requesterName: "alice" })) === null);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures === 0 ? "LFS-UNIT: ALL PASS" : `LFS-UNIT: ${failures} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
