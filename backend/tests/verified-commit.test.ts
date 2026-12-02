/**
 * SB Git — tests/verified-commit.test.ts (Tim SB Git Parity, T-8)
 *
 * Helper verifikasi tanda tangan commit di backend/src/git.ts:
 * verifyCommitSignature + getCommitAuthorEmail + isValidCommitSha.
 *
 * Dijalankan:  cd backend
 *   ADMIN_JWT_SECRET=<redacted> \
 *   npx tsx tests/verified-commit.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres: repo git sungguhan dibuat di direktori sementara
 * (git init --bare + work clone), kunci GPG uji dibuat di GNUPGHOME
 * sementara yang terisolasi, lalu dibersihkan. Butuh binari `gpg`
 * dan `git` di mesin.
 *
 * Yang diuji:
 *   1. Commit ditandatangani kunci uji + kunci itu didaftarkan
 *      -> verified (fingerprint cocok).
 *   2. Commit biasa tanpa tanda tangan -> unsigned.
 *   3. Commit yang isinya diubah setelah ditandatangani (header
 *      gpgsig dipertahankan, isi beda) -> unverified.
 *   4. Commit ditandatangani kunci LAIN yang tidak didaftarkan
 *      -> unverified.
 *   5. SHA tidak valid -> throw; commit tak dikenal -> throw.
 *   6. getCommitAuthorEmail mengembalikan email author.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  getCommitAuthorEmail,
  isValidCommitSha,
  verifyCommitSignature,
} from "../src/git";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

function gpg(home: string, args: string[]): string {
  return execFileSync("gpg", ["--batch", "--homedir", home, ...args], { encoding: "utf8" });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-verify-"));
  const gh = path.join(tmp, "gnupg");
  fs.mkdirSync(gh, { mode: 0o700 });
  try {
    // --- kunci GPG uji (ed25519, tanpa passphrase, tidak kedaluwarsa) ---
    gpg(gh, ["--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", "Test Signer <signer@example.test>", "ed25519", "sign", "0"]);
    gpg(gh, ["--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", "Other Signer <other@example.test>", "ed25519", "sign", "0"]);
    const listOut = gpg(gh, ["--list-keys", "--with-colons", "signer@example.test"]);
    const fpr = (listOut.match(/^fpr:+([0-9A-F]{40}):/m) || [])[1] || "";
    check("setup: fingerprint kunci uji didapat", /^[0-9A-F]{40}$/.test(fpr), fpr);
    const pubkey = gpg(gh, ["--armor", "--export", "signer@example.test"]);
    check("setup: kunci publik terekspor", pubkey.includes("BEGIN PGP PUBLIC KEY BLOCK"));
    if (!fpr || !pubkey.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
      console.log("SETUP GAGAL — hentikan");
      process.exit(1);
    }
    const env = { GNUPGHOME: gh };

    // --- repo git sungguhan ---
    const bare = path.join(tmp, "repo.git");
    const work = path.join(tmp, "work");
    git(tmp, ["init", "--bare", bare]);
    git(tmp, ["clone", bare, work]);
    git(work, ["config", "user.name", "Test Signer"]);
    git(work, ["config", "user.email", "signer@example.test"]);
    git(work, ["config", "user.signingkey", fpr]);
    git(work, ["config", "gpg.program", "gpg"]);

    // 1 — commit bertanda tangan.
    fs.writeFileSync(path.join(work, "README.md"), "# demo\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-S", "-m", "Signed commit"], env);
    git(work, ["push", "origin", "HEAD:main"]);
    const signedSha = git(work, ["rev-parse", "HEAD"]).trim();
    check("setup: sha commit signed 40-hex", /^[0-9a-f]{40}$/.test(signedSha));

    // 2 — commit biasa.
    fs.writeFileSync(path.join(work, "plain.txt"), "no signature\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "Unsigned commit"], env);
    git(work, ["push", "origin", "HEAD:main"]);
    const unsignedSha = git(work, ["rev-parse", "HEAD"]).trim();

    // 4 — commit ditandatangani kunci LAIN (other@example.test).
    const otherList = gpg(gh, ["--list-keys", "--with-colons", "other@example.test"]);
    const otherFpr = (otherList.match(/^fpr:+([0-9A-F]{40}):/m) || [])[1] || "";
    fs.writeFileSync(path.join(work, "other.txt"), "signed by other key\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-S", "-m", "Signed by other key"], { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.signingkey", GIT_CONFIG_VALUE_0: otherFpr });
    git(work, ["push", "origin", "HEAD:main"]);
    const otherSha = git(work, ["rev-parse", "HEAD"]).trim();

    // 3 — commit rusak: ambil objek commit signed, ubah pesannya,
    // header gpgsig dipertahankan -> tanda tangan tidak lagi cocok.
    const raw = execFileSync("git", ["--git-dir", bare, "cat-file", "commit", signedSha], { encoding: "utf8" });
    const tamperedRaw = raw.replace("Signed commit", "Signed commit!!!");
    const tamperedSha = execFileSync(
      "git",
      ["--git-dir", bare, "hash-object", "-t", "commit", "-w", "--stdin"],
      { encoding: "utf8", input: tamperedRaw },
    ).trim();

    // --- verifikasi ---
    const v1 = await verifyCommitSignature(bare, signedSha, [pubkey]);
    check("1: signed + kunci terdaftar -> verified", v1.status === "verified", JSON.stringify(v1));
    check("1: fingerprint cocok dengan kunci uji", (v1.fingerprint || "").toUpperCase() === fpr.toUpperCase(), v1.fingerprint || "");
    check("1: signer terbaca", (v1.signer || "").includes("Test Signer"), v1.signer || "");

    const v2 = await verifyCommitSignature(bare, unsignedSha, [pubkey]);
    check("2: commit biasa -> unsigned", v2.status === "unsigned", JSON.stringify(v2));

    const v3 = await verifyCommitSignature(bare, tamperedSha, [pubkey]);
    check("3: isi diubah setelah sign -> unverified", v3.status === "unverified", JSON.stringify(v3));

    const v4 = await verifyCommitSignature(bare, otherSha, [pubkey]);
    check("4: kunci lain tak terdaftar -> unverified", v4.status === "unverified", JSON.stringify(v4));

    const v5 = await verifyCommitSignature(bare, signedSha, []);
    check("5: signed tapi tanpa kunci terdaftar -> unverified", v5.status === "unverified", JSON.stringify(v5));

    let threw = false;
    try {
      await verifyCommitSignature(bare, "not-a-sha", [pubkey]);
    } catch {
      threw = true;
    }
    check("6: SHA tidak valid -> throw", threw);
    check("6: isValidCommitSha", isValidCommitSha(signedSha) && !isValidCommitSha("xyz") && !isValidCommitSha("a".repeat(39)));
    let threwUnknown = false;
    try {
      await verifyCommitSignature(bare, "0".repeat(40), [pubkey]);
    } catch {
      threwUnknown = true;
    }
    check("6: commit tak dikenal -> throw", threwUnknown);

    const email = await getCommitAuthorEmail(bare, signedSha);
    check("7: author email commit signed", email === "signer@example.test", String(email));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "VERIFIED-COMMIT: ALL PASS" : `VERIFIED-COMMIT: ${failures} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
