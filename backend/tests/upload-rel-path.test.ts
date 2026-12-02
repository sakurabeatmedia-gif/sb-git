/**
 * SB Git — tests/upload-rel-path.test.ts (Tim SB Git Lanjutan, ronde 6, F-1)
 *
 * Validator path relatif upload folder di backend/src/util.ts:
 * cleanUploadRelPath — dipakai endpoint upload agar path bersarang
 * (mis. `src/app.js`) diterima apa adanya, sementara path yang lolos
 * dari folder target ditolak.
 *
 * Dijalankan (perintah ini sudah diuji 2026-12-03, keluar 0 bila semua
 * PASS, 1 bila ada yang gagal):
 *   cd backend && ADMIN_JWT_SECRET=$(openssl rand -hex 32) npx tsx tests/upload-rel-path.test.ts
 *
 * Dua jebakan yang dulu tertulis di header ini:
 *   - `node tests/...` TIDAK jalan: backend/package.json `"type":
 *     "commonjs"` + file ini TypeScript/ESM — harus `npx tsx`.
 *   - Placeholder `<secret-...>` TIDAK bisa dicopy-paste apa adanya:
 *     `<...>` adalah redirect shell, jadi perintah literalnya gagal
 *     (`bash: ...: No such file or directory`). Pakai nilai nyata
 *     32+ karakter seperti di atas (`openssl rand -hex 32`).
 * Secret tetap dibutuhkan walau tes ini murni TANPA Postgres: import
 * `../src/util` menarik `src/env.ts`, yang throw bila ADMIN_JWT_SECRET
 * kosong/placeholder/< 32 karakter. Secret di sini cuma dummy lokal —
 * bukan kredensial apa pun.
 *
 * TANPA Postgres: fungsi ini murni, tidak menyentuh DB/git.
 *
 * Yang diuji:
 *   1. Path polos satu segmen (`app.js`) tetap valid (upload lama).
 *   2. Path bersarang (`src/app.js`, `assets/img/logo.png`) valid.
 *   3. Backslash Windows (`src\app.js`) dinormalisasi jadi slash.
 *   4. Ditolak: kosong, absolut (`/etc/passwd`), `..` di segmen mana pun,
 *      segmen kosong (`src//app.js`, trailing slash), segmen `.`, NUL.
 *   5. Nama file dengan titik di tengah (`my.file.min.js`) tetap valid.
 */
import { cleanUploadRelPath } from "../src/util";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const valid: Array<[string, string]> = [
  ["app.js", "app.js"],
  ["src/app.js", "src/app.js"],
  ["src/util/helpers.js", "src/util/helpers.js"],
  ["assets/img/logo.png", "assets/img/logo.png"],
  ["docs/readme.md", "docs/readme.md"],
  ["src\\app.js", "src/app.js"],
  ["src\\util\\x.js", "src/util/x.js"],
  ["my.file.min.js", "my.file.min.js"],
  ["src/.hidden", "src/.hidden"],
  ["a-b_c/d e.txt", "a-b_c/d e.txt"],
];
for (const [input, want] of valid) {
  check(`valid: ${input}`, cleanUploadRelPath(input) === want, `dapat ${cleanUploadRelPath(input)}`);
}

const invalid = [
  "",
  "/etc/passwd",
  "/src/app.js",
  "../app.js",
  "src/../app.js",
  "src/../../etc/passwd",
  "..",
  "src//app.js",
  "src/app.js/",
  "src/./app.js",
  "./app.js",
  "src/app.js\0x",
];
for (const input of invalid) {
  check(`ditolak: ${JSON.stringify(input)}`, cleanUploadRelPath(input) === null, `dapat ${cleanUploadRelPath(input)}`);
}

if (failures) {
  console.log(`${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("ALL PASS");
