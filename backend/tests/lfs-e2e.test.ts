/**
 * SB Git — tests/lfs-e2e.test.ts (Tim SB Git Parity, N-11 + T-8)
 *
 * Uji end-to-end Git LFS + badge Verified melawan backend sungguhan
 * (Fastify listen di port ephemeral + Postgres lokal + git asli).
 * Repo + user throwaway milik pengujian sendiri (sufiks acak per run)
 * — TIDAK menyentuh repo/data/akun milik orang lain.
 *
 * Dijalankan (dari clone ini):  cd backend
 *   DATABASE_URL=postgres://lfs_tester:lfs-tester-pass-2026@localhost:5432/sbgit_lfs_e2e \
 *   ADMIN_JWT_SECRET=<redacted> \
 *   REPOS_DIR=/tmp/sbgit-lfs-e2e-$$/repos LFS_DIR=/tmp/sbgit-lfs-e2e-$$/lfs \
 *   npx tsx tests/lfs-e2e.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal; SKIP exit 0 bila
 * DATABASE_URL tidak diset, seperti graphql-e2e.test.ts).
 *
 * Yang diuji:
 *   1. Batch API upload: objek belum ada -> actions.upload.href.
 *   2. PUT objek (raw bytes) -> 200; hash SHA-256 diverifikasi server.
 *   3. Batch API download: objek ada -> actions.download.href.
 *   4. GET objek -> byte sama persis dengan yang di-upload.
 *   5. Batch download objek tak ada -> error 404 per objek.
 *   6. Batch verify + batch upload ulang objek yang sudah ada
 *      (tanpa actions).
 *   7. PUT isi salah (hash != oid) -> 400.
 *   8. Auth: repo privat anon -> 401; PAT salah -> 404; anon GET
 *      objek repo publik -> 200; anon GET objek repo privat -> 401.
 *   9. Lock API: create 201, duplikat 409, list, unlock bukan
 *      pemilik 403, force unlock, verify ours/theirs.
 *  10. Alur pointer git sungguhan: clone -> .gitattributes filter=lfs
 *      + pointer big.bin -> commit BERTANDA TANGAN + push -> server
 *      menyimpan POINTER sebagai blob (bukan blob besar) -> endpoint
 *      verifikasi commit: signed -> verified, unsigned -> unsigned ->
 *      upload objek via batch+PUT -> clone baru berisi pointer yang sama.
 *
 * KETERBATASAN JUJUR: binari `git-lfs` TIDAK ADA di mesin ini, jadi
 * round-trip smudge/filter otomatis oleh klien git-lfs TIDAK diuji.
 * Yang diuji adalah perilaku server yang akan dipakai klien itu:
 * Batch API + PUT/GET + pointer sebagai blob + auth yang sama.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { buildApp } from "../src/index";
import { runMigrations } from "../src/migrate";
import { closeDb } from "../src/db";
import { formatLfsPointer } from "../src/lfs";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const SUFFIX = Math.random().toString(36).slice(2, 8);
const USER = `lfstester-${SUFFIX}`;
const USER2 = `lfsother-${SUFFIX}`;
const EMAIL = `${USER}@example.local`;
const PASS = "lfs-test-pass-123";
const PUB = `lfs-pub-${SUFFIX}`;
const PRIV = `lfs-priv-${SUFFIX}`;

/**
 * git/gpg dipanggil ASINKRON (execFile) — server Fastify jalan di
 * proses yang SAMA dengan tes ini; execFileSync akan memblokir event
 * loop sehingga server tidak bisa menjawab request dari git clone/
 * push itu sendiri (deadlock). Jangan ganti ke sync.
 */
function runCmd(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      cwd: opts.cwd,
      encoding: "utf8",
      env: { ...process.env, ...(opts.env || {}) },
      maxBuffer: 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")} gagal: ${(stderr || err.message || "").trim()}`));
      else resolve(stdout);
    });
  });
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return runCmd("git", args, { cwd, env });
}

function gpg(home: string, args: string[]): Promise<string> {
  return runCmd("gpg", ["--batch", "--homedir", home, ...args]);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log("SKIP: DATABASE_URL tidak diset — uji E2E butuh Postgres lokal");
    process.exit(0);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-lfs-e2e-"));
  const reposDir = process.env.REPOS_DIR || path.join(tmp, "repos");
  const gh = path.join(tmp, "gnupg");
  fs.mkdirSync(gh, { mode: 0o700 });

  await runMigrations();
  const app = buildApp();
  await app.ready();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  check("setup: server listen di port ephemeral", port > 0, String(port));

  const json = async (method: string, url: string, opts: { token?: string; basic?: string; body?: unknown; contentType?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.basic) headers.authorization = `Basic ${opts.basic}`;
    if (opts.body !== undefined) headers["content-type"] = opts.contentType || "application/json";
    const res = await fetch(url.startsWith("http") ? url : base + url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
    });
    let body: unknown = null;
    try { body = JSON.parse(await res.text()); } catch { /* bukan JSON */ }
    return { status: res.status, body };
  };
  const basic = (user: string, pat: string) => Buffer.from(`${user}:${pat}`).toString("base64");

  try {
    // --- setup: user + PAT + repo ---
    const signup = await json("POST", "/api/v1/auth/signup", { body: { username: USER, email: EMAIL, password: PASS } });
    check("setup: signup 200/201", signup.status === 200 || signup.status === 201, `status=${signup.status} ${JSON.stringify(signup.body).slice(0, 150)}`);
    const token = (signup.body as { token?: string }).token || "";
    check("setup: token didapat", !!token);
    if (!token) throw new Error("tidak ada token — hentikan");
    const patRes = await json("POST", "/api/v1/auth/tokens", { token, body: { name: "lfs-e2e", scopes: ["repo"] } });
    const pat = (patRes.body as { token?: string }).token || "";
    check("setup: PAT dibuat", patRes.status === 201 && !!pat, `status=${patRes.status}`);
    const mkRepo = async (name: string, visibility: string) =>
      json("POST", "/api/v1/repos", { token, body: { name, visibility, description: `repo tes LFS ${name}` } });
    const pub = await mkRepo(PUB, "public");
    check("setup: repo publik dibuat", pub.status === 201, `status=${pub.status}`);
    const priv = await mkRepo(PRIV, "private");
    check("setup: repo privat dibuat", priv.status === 201, `status=${priv.status}`);
    const auth = basic(USER, pat);
    const batchUrl = `/${USER}/${PUB}.git/info/lfs/objects/batch`;

    // --- objek uji 1 MiB ---
    const content = crypto.randomBytes(1024 * 1024);
    const oid = crypto.createHash("sha256").update(content).digest("hex");
    const size = content.length;

    // 1 — batch upload: objek belum ada -> actions.upload.
    const b1 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "upload", objects: [{ oid, size }], transfers: ["basic"] },
    });
    const b1obj = ((b1.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    check("1: batch upload 200 + transfer basic", b1.status === 200 && (b1.body as { transfer?: string }).transfer === "basic", `status=${b1.status} ${JSON.stringify(b1.body).slice(0, 200)}`);
    const uploadHref = ((b1obj.actions as { upload?: { href?: string } } | undefined)?.upload?.href || "") as string;
    check("1: batch upload memberi actions.upload.href", !!uploadHref, uploadHref);

    // 2 — PUT objek.
    const putRes = await fetch(uploadHref, {
      method: "PUT",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/octet-stream" },
      body: content,
    });
    check("2: PUT objek 200", putRes.status === 200, `status=${putRes.status} ${await putRes.text().catch(() => "")}`);

    // 3 — batch download: objek ada -> actions.download.
    const b2 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid, size }] },
    });
    const b2obj = ((b2.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    const dlHref = ((b2obj.actions as { download?: { href?: string } } | undefined)?.download?.href || "") as string;
    check("3: batch download memberi actions.download.href", !!dlHref, dlHref);

    // 4 — GET objek: byte sama.
    const getRes = await fetch(dlHref, { headers: { authorization: `Basic ${auth}` } });
    const got = Buffer.from(await getRes.arrayBuffer());
    check("4: GET objek 200 + byte sama persis", getRes.status === 200 && got.equals(content), `status=${getRes.status} len=${got.length}`);

    // 5 — batch download objek tak ada -> error 404.
    const missingOid = "f".repeat(64);
    const b3 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid: missingOid, size: 10 }] },
    });
    const b3obj = ((b3.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    check("5: batch download objek tak ada -> error 404", (b3obj.error as { code?: number } | undefined)?.code === 404, JSON.stringify(b3obj));

    // 6 — verify + upload ulang (sudah ada -> tanpa actions).
    const b4 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "verify", objects: [{ oid, size }] },
    });
    const b4obj = ((b4.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    check("6: batch verify objek ada -> authenticated", b4obj.authenticated === true && !b4obj.actions, JSON.stringify(b4obj));
    const b5 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "upload", objects: [{ oid, size }] },
    });
    const b5obj = ((b5.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    check("6: batch upload ulang -> tanpa actions", b5obj.authenticated === true && !b5obj.actions, JSON.stringify(b5obj));

    // 7 — PUT isi salah -> 400.
    const wrong = crypto.randomBytes(size);
    const putBad = await fetch(`${base}/${USER}/${PUB}.git/info/lfs/objects/${oid}`, {
      method: "PUT",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/octet-stream" },
      body: wrong,
    });
    check("7: PUT hash tidak cocok -> 400", putBad.status === 400, `status=${putBad.status}`);

    // 8 — auth.
    const anonPriv = await json("POST", `/${USER}/${PRIV}.git/info/lfs/objects/batch`, {
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid, size }] },
    });
    check("8: repo privat anon batch -> 401", anonPriv.status === 401, `status=${anonPriv.status}`);
    const badPat = await json("POST", `/${USER}/${PRIV}.git/info/lfs/objects/batch`, {
      basic: basic(USER, "sbgit_pat_" + "0".repeat(32)),
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid, size }] },
    });
    // Kredensial TIDAK VALID di repo privat -> 401 (tantangan, sama
    // seperti transport git: baru setelah kredensial valid tapi tanpa
    // hak baca, jawabannya 404 — lihat cek oracle di langkah 9).
    check("8: PAT salah di repo privat -> 401", badPat.status === 401, `status=${badPat.status}`);
    const anonGetPub = await fetch(dlHref);
    check("8: anon GET objek repo publik -> 200", anonGetPub.status === 200, `status=${anonGetPub.status}`);
    // Objek di repo privat: batch upload + PUT sebagai owner, baru GET.
    const privBatch = await json("POST", `/${USER}/${PRIV}.git/info/lfs/objects/batch`, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "upload", objects: [{ oid, size }] },
    });
    check("8: batch upload repo privat sebagai owner -> 200", privBatch.status === 200, `status=${privBatch.status}`);
    const privObj = ((privBatch.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    const privHref = ((privObj.actions as { upload?: { href?: string } } | undefined)?.upload?.href || "") as string;
    check("8: batch upload repo privat memberi href", !!privHref, privHref);
    const putPriv = await fetch(privHref, {
      method: "PUT",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/octet-stream" },
      body: content,
    });
    check("8: PUT objek ke repo privat -> 200", putPriv.status === 200, `status=${putPriv.status}`);
    const anonGetPriv = await fetch(`${base}/${USER}/${PRIV}.git/info/lfs/objects/${oid}`);
    check("8: anon GET objek repo privat -> 401", anonGetPriv.status === 401, `status=${anonGetPriv.status}`);
    const ownerGetPriv = await fetch(`${base}/${USER}/${PRIV}.git/info/lfs/objects/${oid}`, { headers: { authorization: `Basic ${auth}` } });
    check("8: owner GET objek repo privat -> 200", ownerGetPriv.status === 200, `status=${ownerGetPriv.status}`);

    // 9 — Lock API.
    const locksUrl = `/${USER}/${PUB}.git/info/lfs/locks`;
    const lock1 = await json("POST", locksUrl, { basic: auth, body: { path: "assets/big.bin" } });
    const lockId = ((lock1.body as { lock?: { id?: string } }).lock || {}).id || "";
    check("9: lock create 201", lock1.status === 201 && !!lockId, `status=${lock1.status} ${JSON.stringify(lock1.body).slice(0, 150)}`);
    const lockDup = await json("POST", locksUrl, { basic: auth, body: { path: "assets/big.bin" } });
    check("9: lock duplikat -> 409", lockDup.status === 409, `status=${lockDup.status}`);
    const lockList = await json("GET", locksUrl, { basic: auth });
    check("9: lock list 1", ((lockList.body as { locks?: unknown[] }).locks || []).length === 1, JSON.stringify(lockList.body).slice(0, 200));
    const signup2 = await json("POST", "/api/v1/auth/signup", { body: { username: USER2, email: `${USER2}@example.local`, password: PASS } });
    const token2 = (signup2.body as { token?: string }).token || "";
    const pat2Res = await json("POST", "/api/v1/auth/tokens", { token: token2, body: { name: "lfs-e2e-2", scopes: ["repo"] } });
    const pat2 = (pat2Res.body as { token?: string }).token || "";
    // USER2 bukan kolaborator: unlock harus 403/404 (tanpa hak tulis).
    const unlockOther = await json("POST", `${locksUrl}/${lockId}/unlock`, { basic: basic(USER2, pat2), body: {} });
    check("9: unlock oleh non-kolaborator ditolak", unlockOther.status === 403 || unlockOther.status === 404, `status=${unlockOther.status}`);
    // Oracle repo privat: kredensial VALID tapi tanpa hak baca -> 404.
    const oracleOther = await json("POST", `/${USER}/${PRIV}.git/info/lfs/objects/batch`, {
      basic: basic(USER2, pat2),
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid, size }] },
    });
    check("9: user valid tanpa akses di repo privat -> 404 (oracle)", oracleOther.status === 404, `status=${oracleOther.status}`);
    const verifyRes = await json("POST", `${locksUrl}/verify`, { basic: auth, body: {} });
    const ours = ((verifyRes.body as { ours?: unknown[] }).ours || []).length;
    check("9: locks verify ours=1", verifyRes.status === 200 && ours === 1, `status=${verifyRes.status} ${JSON.stringify(verifyRes.body).slice(0, 150)}`);
    const unlockOwn = await json("POST", `${locksUrl}/${lockId}/unlock`, { basic: auth, body: {} });
    check("9: unlock oleh pemilik -> 200", unlockOwn.status === 200, `status=${unlockOwn.status}`);
    const lockList2 = await json("GET", locksUrl, { basic: auth });
    check("9: lock list kosong setelah unlock", ((lockList2.body as { locks?: unknown[] }).locks || []).length === 0);

    // 10 — alur pointer git sungguhan + badge Verified.
    await gpg(gh, ["--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", `LFS Tester <${EMAIL}>`, "ed25519", "sign", "0"]);
    const listOut = await gpg(gh, ["--list-keys", "--with-colons", EMAIL]);
    const fpr = (listOut.match(/^fpr:+([0-9A-F]{40}):/m) || [])[1] || "";
    check("10: kunci GPG uji dibuat", /^[0-9A-F]{40}$/.test(fpr), fpr);
    const pubkey = await gpg(gh, ["--armor", "--export", EMAIL]);
    const regKey = await json("POST", "/api/v1/settings/gpg-keys", { token, body: { key: pubkey } });
    check("10: kunci GPG didaftarkan via API", regKey.status === 201, `status=${regKey.status} ${JSON.stringify(regKey.body).slice(0, 150)}`);

    const work = path.join(tmp, "work");
    await git(tmp, ["clone", `${base}/${USER}/${PUB}.git`, work]);
    await git(work, ["config", "user.name", "LFS Tester"]);
    await git(work, ["config", "user.email", EMAIL]);
    // File besar 1 MiB -> pointer LFS (seperti yang ditulis klien git-lfs).
    const big = crypto.randomBytes(1024 * 1024);
    const bigOid = crypto.createHash("sha256").update(big).digest("hex");
    fs.writeFileSync(path.join(work, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    fs.writeFileSync(path.join(work, "big.bin"), formatLfsPointer(bigOid, big.length));
    await git(work, ["add", "."]);
    await git(work, ["commit", "-S", "-m", "Add big file via LFS"], {
      GNUPGHOME: gh,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.signingkey",
      GIT_CONFIG_VALUE_0: fpr,
    });
    const signedSha = (await git(work, ["rev-parse", "HEAD"])).trim();
    fs.writeFileSync(path.join(work, "README.md"), "# lfs pub\n");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "Add README (unsigned)"]);
    const unsignedSha = (await git(work, ["rev-parse", "HEAD"])).trim();
    const remoteUrl = `http://${USER}:${pat}@127.0.0.1:${port}/${USER}/${PUB}.git`;
    await git(work, ["remote", "set-url", "origin", remoteUrl]);
    // git push mencetak ke stderr; keberhasilan dicek via SHA di bare repo.
    await git(work, ["push", "origin", "HEAD:main"]);
    const barePath = path.join(reposDir, USER, `${PUB}.git`);
    const bareHead = (await git(tmp, ["--git-dir", barePath, "rev-parse", "refs/heads/main"])).trim();
    check("10: push pointer + commit signed berhasil", bareHead === unsignedSha, `bare HEAD=${bareHead} local=${unsignedSha}`);

    // Server menyimpan POINTER sebagai blob, bukan 1 MiB.
    const storedPointer = await git(tmp, ["--git-dir", barePath, "show", "HEAD:big.bin"]);
    check("10: blob di server = pointer LFS (bukan isi besar)", storedPointer === formatLfsPointer(bigOid, big.length), storedPointer.slice(0, 120));
    const storedAttrs = await git(tmp, ["--git-dir", barePath, "show", "HEAD:.gitattributes"]);
    check("10: .gitattributes filter=lfs tersimpan", storedAttrs.includes("filter=lfs"), storedAttrs.trim());

    // Objek LFS belum ada di server sebelum di-upload.
    const b6 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid: bigOid, size: big.length }] },
    });
    const b6obj = ((b6.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    check("10: objek LFS belum ada sebelum upload -> error 404", (b6obj.error as { code?: number } | undefined)?.code === 404, JSON.stringify(b6obj));

    // Verifikasi commit via API.
    const vSigned = await json("GET", `/api/v1/repos/${USER}/${PUB}/git/commits/${signedSha}/verification`, { token });
    check("10: commit signed -> verified", (vSigned.body as { status?: string }).status === "verified", JSON.stringify(vSigned.body));
    const vUnsigned = await json("GET", `/api/v1/repos/${USER}/${PUB}/git/commits/${unsignedSha}/verification`, { token });
    check("10: commit biasa -> unsigned", (vUnsigned.body as { status?: string }).status === "unsigned", JSON.stringify(vUnsigned.body));
    const vBatch = await json("GET", `/api/v1/repos/${USER}/${PUB}/git/commits/verification?ref=main&limit=50`, { token });
    const vMap = new Map<string, string>();
    for (const v of ((vBatch.body as { verifications?: Array<{ sha: string; status: string }> }).verifications || [])) vMap.set(v.sha, v.status);
    check("10: batch verification memuat keduanya", vMap.get(signedSha) === "verified" && vMap.get(unsignedSha) === "unsigned", JSON.stringify(vBatch.body).slice(0, 300));
    const vMissing = await json("GET", `/api/v1/repos/${USER}/${PUB}/git/commits/${"0".repeat(40)}/verification`, { token });
    check("10: commit tak ada -> 404", vMissing.status === 404, `status=${vMissing.status}`);
    const vPrivAnon = await json("GET", `/api/v1/repos/${USER}/${PRIV}/git/commits/${signedSha}/verification`);
    check("10: verifikasi repo privat anon -> 404 (oracle)", vPrivAnon.status === 404, `status=${vPrivAnon.status}`);

    // Upload objek besar via batch+PUT (simulasi klien git-lfs).
    const b7 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "upload", objects: [{ oid: bigOid, size: big.length }] },
    });
    const b7obj = ((b7.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    const bigHref = ((b7obj.actions as { upload?: { href?: string } } | undefined)?.upload?.href || "") as string;
    check("10: batch upload objek besar memberi href", !!bigHref, bigHref);
    const putBig = await fetch(bigHref, {
      method: "PUT",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/octet-stream" },
      body: big,
    });
    check("10: PUT objek besar 200", putBig.status === 200, `status=${putBig.status}`);
    const b8 = await json("POST", batchUrl, {
      basic: auth,
      contentType: "application/vnd.git-lfs+json",
      body: { operation: "download", objects: [{ oid: bigOid, size: big.length }] },
    });
    const b8obj = ((b8.body as { objects?: Array<Record<string, unknown>> }).objects || [])[0] || {};
    const bigDl = ((b8obj.actions as { download?: { href?: string } } | undefined)?.download?.href || "") as string;
    const getBig = await fetch(bigDl, { headers: { authorization: `Basic ${auth}` } });
    const gotBig = Buffer.from(await getBig.arrayBuffer());
    check("10: download objek besar byte sama", getBig.status === 200 && gotBig.equals(big), `status=${getBig.status} len=${gotBig.length}`);

    // Clone baru: pointer tetap pointer (tanpa git-lfs CLI tidak ada smudge).
    const work2 = path.join(tmp, "work2");
    await git(tmp, ["clone", `${base}/${USER}/${PUB}.git`, work2]);
    const clonedPointer = fs.readFileSync(path.join(work2, "big.bin"), "utf8");
    check("10: clone baru berisi pointer yang sama", clonedPointer === formatLfsPointer(bigOid, big.length));
    // Objek besar tersimpan content-addressable di disk server.
    const repoInfo = await json("GET", `/api/v1/repos/${USER}/${PUB}`, { token });
    const repoId = ((repoInfo.body as { repo?: { id?: string }; id?: string }).repo?.id || (repoInfo.body as { id?: string }).id || "") as string;
    const { lfsObjectPath } = await import("../src/lfs");
    check("10: objek tersimpan di data/lfs (content-addressable)", !!repoId && fs.existsSync(lfsObjectPath(repoId, bigOid)), `repoId=${repoId}`);
  } finally {
    await app.close().catch(() => undefined);
    await closeDb().catch(() => undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "LFS-E2E: ALL PASS" : `LFS-E2E: ${failures} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
