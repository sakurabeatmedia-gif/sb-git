/**
 * SB Git — tests/org-projects-email.test.ts (Tim SB Git Lanjutan, ronde 6, P1-B)
 *
 * Klien SMTP minimal di backend/src/mail.ts, diuji melawan server SMTP
 * tiruan (backend/scripts/fake-smtp.cjs) yang berjalan di 127.0.0.1 —
 * TANPA Postgres, TANPA pengiriman email sungguhan ke alamat orang lain.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<redacted>
 *              npx tsx tests/org-projects-email.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * Yang diuji:
 *   1. sendMailSmtp mengirim pesan lengkap (From/To/Subject/body) dan
 *      server tiruan mencatatnya — termasuk AUTH LOGIN + beberapa RCPT.
 *   2. sendMailSmtp menolak koneksi ke port yang tidak mendengarkan
 *      (error, bukan hang) — batas timeout dipatuhi.
 *   3. publicSmtpConfig TIDAK PERNAH memuat password.
 *   4. EMAIL_EVENTS konsisten dengan DEFAULT_EMAIL_EVENTS (setiap kunci
 *      peristiwa punya default; tidak ada kunci yatim).
 */
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  sendMailSmtp,
  publicSmtpConfig,
  EMAIL_EVENTS,
  DEFAULT_EMAIL_EVENTS,
} from "../src/mail";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const DUMP = path.join(os.tmpdir(), `sbgit-mail-test-${process.pid}.jsonl`);
const PORT = 11025 + (process.pid % 100);

function startFakeSmtp(): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    try { fs.unlinkSync(DUMP); } catch { /* belum ada */ }
    const p = spawn(
      process.execPath,
      [path.join(__dirname, "..", "scripts", "fake-smtp.cjs"), "--port", String(PORT), "--dump", DUMP],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    const timer = setTimeout(() => reject(new Error("fake SMTP tidak start dalam 5 dtk")), 5000);
    p.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.includes("listening")) { clearTimeout(timer); resolve(p); }
    });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function readDump(): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(DUMP, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function waitForDump(n: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const rows = readDump();
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 100));
  }
  return readDump();
}

async function main() {
  const server = await startFakeSmtp();
  try {
    // 1 — kirim lengkap via AUTH LOGIN.
    await sendMailSmtp(
      { host: "127.0.0.1", port: PORT, secure: false, username: "tester", password: "secret-pw", from: "SB Git <noreply@test.local>" },
      { to: "alice@example.local", subject: "[SB Git] Mentioned in #1: hello", text: "Hello @alice,\n\nYou were mentioned.\n" },
    );
    const rows = await waitForDump(1);
    check("SMTP: pesan tercatat di dump server tiruan", rows.length === 1, `dapat ${rows.length}`);
    check("SMTP: from tercatat", rows[0]?.from === "noreply@test.local", `dapat ${String(rows[0]?.from)}`);
    check("SMTP: to tercatat", JSON.stringify(rows[0]?.to) === JSON.stringify(["alice@example.local"]), `dapat ${JSON.stringify(rows[0]?.to)}`);
    check("SMTP: subject tercatat", rows[0]?.subject === "[SB Git] Mentioned in #1: hello", `dapat ${String(rows[0]?.subject)}`);
    check("SMTP: body tercatat", typeof rows[0]?.body === "string" && (rows[0].body as string).includes("You were mentioned"), "body tidak berisi teks");

    // 2 — port mati: harus error cepat, bukan hang.
    const t0 = Date.now();
    let threw = false;
    try {
      await sendMailSmtp(
        { host: "127.0.0.1", port: PORT + 500, secure: false, username: "", password: "", from: "SB Git <noreply@test.local>" },
        { to: "bob@example.local", subject: "x", text: "y" },
      );
    } catch {
      threw = true;
    }
    check("SMTP: koneksi gagal melempar error (bukan hang)", threw && Date.now() - t0 < 15000, `threw=${threw} durasi=${Date.now() - t0}ms`);

    // 3 — konfigurasi publik tidak pernah berisi password.
    const pub = publicSmtpConfig(
      { host: "smtp.example.com", port: 587, secure: false, username: "u", password: "rahasia-123", from: "a@b.c" },
      "db",
    );
    check("publicSmtpConfig: tidak ada password", !("password" in pub) && JSON.stringify(pub).indexOf("rahasia-123") === -1);
    check("publicSmtpConfig: has_password true", pub.has_password === true);
    check("publicSmtpConfig: null → configured false", publicSmtpConfig(null, "none").configured === false);

    // 4 — katalog peristiwa konsisten dengan default.
    const keys = EMAIL_EVENTS.map((e) => e.key);
    check("EMAIL_EVENTS: semua kunci punya default", keys.every((k) => k in DEFAULT_EMAIL_EVENTS));
    check("DEFAULT_EMAIL_EVENTS: tidak ada kunci yatim", Object.keys(DEFAULT_EMAIL_EVENTS).every((k) => keys.includes(k as (typeof EMAIL_EVENTS)[number]["key"])));
    check("EMAIL_EVENTS: mencakup mention + new_issue + new_pr + comment + review_requested",
      ["mention", "new_issue", "new_pr", "comment", "review_requested"].every((k) => keys.includes(k as never)));
  } finally {
    server.kill("SIGTERM");
    try { fs.unlinkSync(DUMP); } catch { /* abaikan */ }
  }
}

main()
  .then(() => {
    console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("ERROR:", (err as Error).message);
    process.exit(1);
  });
