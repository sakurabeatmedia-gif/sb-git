/**
 * SB Git — tests/ssh-command.test.ts (Tim SB Git Lanjutan, ronde 6, G-1)
 *
 * Parser perintah exec SSH di backend/src/ssh.ts: satu-satunya perintah
 * yang diterima server SSH adalah `git-upload-pack` / `git-receive-pack`
 * untuk satu path `owner/repo[.git]`. Yang lain harus ditolak (null) —
 * termasuk perintah shell, flag tambahan, path absolut/escape, dan
 * nama owner/repo yang tidak valid — supaya tidak ada perintah apa pun
 * selain git pack yang bisa dieksekusi lewat SSH.
 *
 * Dijalankan:  cd backend && ALLOW_INSECURE_DEFAULTS=true npx tsx tests/ssh-command.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal). TANPA Postgres.
 *
 * CATATAN ENV (ronde 6, P1-A): tes ini mengimpor backend/src/ssh, yang
 * menarik backend/src/env — dan env MENOLAK start tanpa ADMIN_JWT_SECRET
 * kecuali ALLOW_INSECURE_DEFAULTS=true (lihat backend/src/env.ts,
 * requireAdminJwtSecret). Jadi JANGAN jalankan polos `npx tsx ...` tanpa
 * env itu (akan gagal sebelum satu pun PASS tercetak); pakai perintah
 * di atas, atau set ADMIN_JWT_SECRET sendiri.
 */
import { fingerprintOfBlob, parseGitSshCommand } from "../src/ssh";

let pass = 0;
let fail = 0;

function ok(name: string, cond: boolean): void {
  if (cond) {
    pass++;
    console.log(`PASS: ${name}`);
  } else {
    fail++;
    console.log(`FAIL: ${name}`);
  }
}

function eq(name: string, got: unknown, want: unknown): void {
  ok(name, JSON.stringify(got) === JSON.stringify(want));
}

// Perintah git normal (yang dikirim klien git sungguhan).
eq("upload-pack quoted", parseGitSshCommand("git-upload-pack 'alice/my-repo.git'"), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("receive-pack quoted", parseGitSshCommand("git-receive-pack 'alice/my-repo.git'"), {
  command: "git-receive-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("tanpa .git", parseGitSshCommand("git-upload-pack 'alice/my-repo'"), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("leading slash", parseGitSshCommand("git-upload-pack '/alice/my-repo.git'"), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("bare arg", parseGitSshCommand("git-upload-pack alice/my-repo.git"), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("double quotes", parseGitSshCommand('git-upload-pack "alice/my-repo.git"'), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "my-repo",
});
eq("repo nama bebas GitHub", parseGitSshCommand("git-upload-pack 'alice/My Repo 2.0.git'"), {
  command: "git-upload-pack",
  owner: "alice",
  repo: "My Repo 2.0",
});

// Penolakan: bukan git pack, shell, flag, path jahat.
ok("shell ditolak", parseGitSshCommand("ls -la") === null);
ok("cat ditolak", parseGitSshCommand("cat /etc/passwd") === null);
ok("git-upload-pack tanpa arg ditolak", parseGitSshCommand("git-upload-pack") === null);
ok("flag tambahan ditolak", parseGitSshCommand("git-upload-pack --stateless-rpc 'a/b.git'") === null);
ok("dua arg ditolak", parseGitSshCommand("git-upload-pack 'a/b.git' 'c/d.git'") === null);
ok("tiga segmen ditolak", parseGitSshCommand("git-upload-pack 'a/b/c.git'") === null);
ok("tanpa slash ditolak", parseGitSshCommand("git-upload-pack 'justrepo.git'") === null);
ok(".. ditolak", parseGitSshCommand("git-upload-pack 'a/../../etc.git'") === null);
ok("owner .. ditolak", parseGitSshCommand("git-upload-pack '../repo.git'") === null);
ok("owner diawali - ditolak", parseGitSshCommand("git-upload-pack '-x/repo.git'") === null);
ok("repo .. ditolak", parseGitSshCommand("git-upload-pack 'a/..git'") === null);
ok("perintah lain ditolak", parseGitSshCommand("git-receive-pack; rm -rf /") === null);
ok("quote tak seimbang ditolak", parseGitSshCommand("git-upload-pack 'a/b.git") === null);
ok("string kosong ditolak", parseGitSshCommand("") === null);
ok("newline injection ditolak", parseGitSshCommand("git-upload-pack 'a/b.git'\nrm -rf /") === null);

// Fingerprint blob: sama dengan sshFingerprint() util (SHA256 base64
// tanpa padding) — dipakai auth lookup di ssh.ts.
import * as crypto from "crypto";
const blob = Buffer.from("test-blob");
const want = "SHA256:" + crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
ok("fingerprintOfBlob", fingerprintOfBlob(blob) === want);

// Verifikasi tanda tangan (KRITIS: ssh2 tidak memverifikasi sendiri —
// tanpa ini, public key korban saja sudah cukup untuk login).
import { verifyPublicKeySignature } from "../src/ssh";

/** Blob kunci publik SSH (wire format) dari KeyObject ed25519. */
function ed25519SshBlob(pub: crypto.KeyObject): Buffer {
  const der = pub.export({ type: "spki", format: "der" });
  const raw = der.subarray(der.length - 32); // 32 byte terakhir = kunci mentah
  const out = Buffer.alloc(4 + 11 + 4 + 32);
  out.writeUInt32BE(11, 0);
  out.write("ssh-ed25519", 4);
  out.writeUInt32BE(32, 15);
  raw.copy(out, 19);
  return out;
}

const edA = crypto.generateKeyPairSync("ed25519");
const edB = crypto.generateKeyPairSync("ed25519");
const edBlobA = ed25519SshBlob(edA.publicKey);
const edSigA = crypto.sign(null, blob, edA.privateKey);
const edSigB = crypto.sign(null, blob, edB.privateKey);
ok("ed25519: tanda tangan benar diterima", verifyPublicKeySignature(edBlobA, blob, edSigA) === true);
ok("ed25519: tanda tangan kunci lain ditolak", verifyPublicKeySignature(edBlobA, blob, edSigB) === false);
ok("ed25519: tanda tangan sampah ditolak", verifyPublicKeySignature(edBlobA, blob, Buffer.from("garbage")) === false);
ok("ed25519: blob lain ditolak", verifyPublicKeySignature(edBlobA, Buffer.from("other"), edSigA) === false);

const rsaA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaB = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
/** Blob kunci publik SSH (wire format) dari KeyObject RSA. */
function rsaSshBlob(pub: crypto.KeyObject): Buffer {
  const jwk = pub.export({ format: "jwk" });
  // mpint = bytes mentah (dengan 0x00 di depan bila bit tertinggi 1);
  // prefix panjang 4-byte ditambahkan SEKALI oleh loop di bawah.
  const mpint = (b64: string): Buffer => {
    let b = Buffer.from(b64, "base64url");
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return b;
  };
  const parts = [Buffer.from("ssh-rsa"), mpint(jwk.e as string), mpint(jwk.n as string)];
  const out: Buffer[] = [];
  for (const p of parts) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length, 0);
    out.push(len, p);
  }
  return Buffer.concat(out);
}
const rsaBlobA = rsaSshBlob(rsaA.publicKey);
// parseKey menerima blob wire SSH; hashAlgo diteruskan seperti ctx.hashAlgo (rsa-sha2-256).
const rsaSigA = crypto.sign("sha256", blob, rsaA.privateKey);
const rsaSigB = crypto.sign("sha256", blob, rsaB.privateKey);
ok("rsa-sha2-256: tanda tangan benar diterima", verifyPublicKeySignature(rsaBlobA, blob, rsaSigA, "sha256") === true);
ok("rsa-sha2-256: tanda tangan kunci lain ditolak", verifyPublicKeySignature(rsaBlobA, blob, rsaSigB, "sha256") === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
