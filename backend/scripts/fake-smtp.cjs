#!/usr/bin/env node
/**
 * SB Git — fake SMTP server untuk pengujian lokal (Tim SB Git Lanjutan,
 * ronde 6, P1-B). BUKAN server produksi: menerima koneksi SMTP polos
 * (tanpa TLS, tanpa verifikasi kredensial apa pun) dan mencatat setiap
 * pesan yang diterima sebagai satu baris JSON ke file dump.
 *
 * Pakai: node scripts/fake-smtp.cjs --port 1025 --dump /tmp/sbgit-mail.jsonl
 * Berhenti dengan SIGINT/SIGTERM. Setiap pesan yang masuk dicatat:
 *   {"ts": "...", "from": "...", "to": ["..."], "subject": "...", "body": "..."}
 *
 * JANGAN jalankan di jaringan publik — server ini menerima apa saja dari
 * siapa saja; pakai hanya di 127.0.0.1 untuk tes lokal.
 */
const fs = require("fs");
const net = require("net");

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const PORT = Number(arg("--port", "1025"));
const HOST = arg("--host", "127.0.0.1");
const DUMP = arg("--dump", "/tmp/sbgit-mail.jsonl");

function log(line) {
  fs.appendFileSync(DUMP, JSON.stringify(line) + "\n");
}

const server = net.createServer((sock) => {
  sock.setEncoding("utf8");
  let buf = "";
  let inData = false;
  let dataLines = [];
  let from = "";
  let to = [];
  let authStage = 0; // 0 idle, 1 menunggu username, 2 menunggu password

  const send = (s) => sock.write(s + "\r\n");
  send("220 fake-smtp.local ESMTP ready");

  sock.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (inData) {
        if (line === ".") {
          inData = false;
          const raw = dataLines.join("\n");
          const subject = (raw.match(/^Subject: (.*)$/m) || [])[1] || "";
          log({ ts: new Date().toISOString(), from, to, subject, body: raw });
          dataLines = [];
          send("250 OK: message accepted");
        } else {
          dataLines.push(line);
        }
        continue;
      }
      const [verb, ...rest] = line.split(" ");
      const argLine = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO":
        case "HELO":
          send("250-fake-smtp.local\r\n250 AUTH LOGIN PLAIN");
          break;
        case "AUTH":
          if (/LOGIN/i.test(argLine)) { authStage = 1; send("334 VXNlcm5hbWU6"); }
          else if (/PLAIN/i.test(argLine)) { send("235 Authentication successful"); }
          else send("504 Unrecognized authentication type");
          break;
        case "MAIL":
          from = (argLine.match(/<([^>]+)>/) || [])[1] || argLine;
          send("250 OK");
          break;
        case "RCPT":
          to.push((argLine.match(/<([^>]+)>/) || [])[1] || argLine);
          send("250 OK");
          break;
        case "DATA":
          inData = true;
          dataLines = [];
          send("354 End data with <CR><LF>.<CR><LF>");
          break;
        case "RSET":
          from = ""; to = []; dataLines = [];
          send("250 OK");
          break;
        case "QUIT":
          send("221 Bye");
          sock.end();
          break;
        default:
          if (authStage === 1) { authStage = 2; send("334 UGFzc3dvcmQ6"); }
          else if (authStage === 2) { authStage = 0; send("235 Authentication successful"); }
          else send("250 OK");
      }
    }
  });
  sock.on("error", () => undefined);
});

server.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`[fake-smtp] listening on ${HOST}:${PORT}, dump: ${DUMP}`);
});
