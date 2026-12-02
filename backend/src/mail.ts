/**
 * SB Git — Notifikasi email via SMTP (Tim SB Git Lanjutan, ronde 6, P1-B).
 *
 * Tanpa dependensi baru: klien SMTP minimal di atas node:net / node:tls
 * (EHLO, STARTTLS, AUTH LOGIN / PLAIN, MAIL FROM / RCPT TO / DATA).
 *
 * Kejujuran adalah fitur di sini: bila SMTP belum dikonfigurasi, TIDAK
 * ADA email yang diklaim terkirim — percobaan pengiriman dicatat di
 * tabel email_deliveries dengan status skipped_no_smtp, dan UI membaca
 * status itu. Bila pengguna mematikan suatu peristiwa, statusnya
 * skipped_disabled. Kegagalan SMTP tidak pernah menggagalkan request
 * yang memicu notifikasi (pengiriman jalan fire-and-forget dengan
 * try/catch di deliverEmailForNotification).
 *
 * Konfigurasi dibaca dengan urutan: baris site_settings kunci 'smtp'
 * (diatur lewat Settings → SMTP, hanya is_admin) → variabel env
 * SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS /
 * SMTP_FROM. Tanpa keduanya, isSmtpConfigured() = false.
 */
import * as net from "net";
import * as tls from "tls";
import { pool } from "./db";
import { config } from "./env";

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = implicit TLS (port 465); false = plain + STARTTLS bila ditawarkan. */
  secure: boolean;
  username: string;
  password: string;
  from: string;
}

/** Peristiwa notifikasi yang bisa dipilih per pengguna (alasan `reason`). */
export const EMAIL_EVENTS = [
  { key: "mention", label: "Mentions — someone @mentions you" },
  { key: "new_issue", label: "New issues in repositories you watch" },
  { key: "new_pr", label: "New pull requests in repositories you watch" },
  { key: "comment", label: "Comments on issues, PRs and discussions" },
  { key: "review_requested", label: "Review requested from you" },
  { key: "review", label: "Reviews on your pull requests" },
  { key: "assign", label: "Issues assigned to you" },
  { key: "merged", label: "Your pull requests merged" },
  { key: "discussion", label: "Discussion activity" },
  { key: "org_invite", label: "Organization invitations" },
] as const;

export type EmailEventKey = (typeof EMAIL_EVENTS)[number]["key"];

export const DEFAULT_EMAIL_EVENTS: Record<string, boolean> = {
  mention: true,
  new_issue: true,
  new_pr: true,
  comment: true,
  review_requested: true,
  review: true,
  assign: true,
  merged: true,
  discussion: true,
  org_invite: true,
};

export interface EmailPrefs {
  email_enabled: boolean;
  events: Record<string, boolean>;
}

export async function getEmailPrefs(userId: string): Promise<EmailPrefs> {
  try {
    const { rows } = await pool.query(
      "SELECT email_enabled, events FROM email_notification_prefs WHERE user_id=$1",
      [userId],
    );
    if (!rows.length) return { email_enabled: true, events: { ...DEFAULT_EMAIL_EVENTS } };
    const events = { ...DEFAULT_EMAIL_EVENTS, ...((rows[0].events as Record<string, boolean>) || {}) };
    return { email_enabled: !!rows[0].email_enabled, events };
  } catch {
    // Tabel belum termigrasi (mis. instance lama): default aktif — jangan
    // gagalkan notifikasi in-app karena preferensi email tidak terbaca.
    return { email_enabled: true, events: { ...DEFAULT_EMAIL_EVENTS } };
  }
}

export async function setEmailPrefs(
  userId: string,
  prefs: { email_enabled?: boolean; events?: Record<string, boolean> },
): Promise<EmailPrefs> {
  const current = await getEmailPrefs(userId);
  const next: EmailPrefs = {
    email_enabled: prefs.email_enabled ?? current.email_enabled,
    events: { ...current.events, ...(prefs.events || {}) },
  };
  // Hanya kunci peristiwa yang dikenal yang disimpan — kunci asing dibuang.
  const clean: Record<string, boolean> = {};
  for (const e of EMAIL_EVENTS) clean[e.key] = next.events[e.key] !== false;
  next.events = clean;
  await pool.query(
    `INSERT INTO email_notification_prefs (user_id, email_enabled, events)
     VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET email_enabled=$2, events=$3, updated_at=now()`,
    [userId, next.email_enabled, JSON.stringify(next.events)],
  );
  return next;
}

/** Baca konfigurasi SMTP dari DB (site_settings 'smtp'), fallback env. */
export async function getSmtpConfig(): Promise<SmtpConfig | null> {
  try {
    const { rows } = await pool.query("SELECT value FROM site_settings WHERE key='smtp'");
    if (rows.length && rows[0].value && typeof rows[0].value === "object") {
      const v = rows[0].value as Record<string, unknown>;
      if (typeof v.host === "string" && v.host.trim()) {
        return {
          host: v.host.trim(),
          port: Number(v.port) || 587,
          secure: !!v.secure,
          username: typeof v.username === "string" ? v.username : "",
          password: typeof v.password === "string" ? v.password : "",
          from: typeof v.from === "string" && v.from.trim() ? v.from.trim() : "SB Git <noreply@localhost>",
        };
      }
      // Baris ada tapi host kosong = konfigurasi sengaja dihapus.
      if ("host" in v) return null;
    }
  } catch {
    // Tabel site_settings belum ada (migrasi 009 belum jalan): fallback env.
  }
  const host = (process.env.SMTP_HOST || "").trim();
  if (!host) return null;
  return {
    host,
    port: Number(process.env.SMTP_PORT || (process.env.SMTP_SECURE === "true" ? 465 : 587)),
    secure: process.env.SMTP_SECURE === "true",
    username: process.env.SMTP_USER || "",
    password: process.env.SMTP_PASS || "",
    from: process.env.SMTP_FROM || "SB Git <noreply@localhost>",
  };
}

export async function isSmtpConfigured(): Promise<boolean> {
  return (await getSmtpConfig()) !== null;
}

/** Simpan konfigurasi SMTP (hanya dipanggil endpoint admin). */
export async function setSmtpConfig(cfg: SmtpConfig | null): Promise<void> {
  if (cfg === null) {
    await pool.query("DELETE FROM site_settings WHERE key='smtp'");
    return;
  }
  await pool.query(
    `INSERT INTO site_settings (key, value) VALUES ('smtp', $1)
     ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now()`,
    [JSON.stringify(cfg)],
  );
}

/** Bentuk publik konfigurasi SMTP — TIDAK PERNAH berisi password. */
export function publicSmtpConfig(cfg: SmtpConfig | null, source: "db" | "env" | "none"): Record<string, unknown> {
  if (!cfg) return { configured: false, source: "none" };
  return {
    configured: true,
    source,
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    username: cfg.username,
    from: cfg.from,
    has_password: cfg.password.length > 0,
  };
}

/** Dari mana konfigurasi SMTP berasal (untuk label jujur di UI). */
export async function smtpConfigSource(): Promise<"db" | "env" | "none"> {
  try {
    const { rows } = await pool.query("SELECT value FROM site_settings WHERE key='smtp'");
    if (rows.length && rows[0].value && typeof rows[0].value === "object" && "host" in rows[0].value) {
      return (rows[0].value as Record<string, unknown>).host ? "db" : "none";
    }
  } catch {
    /* abaikan — fallback env di bawah */
  }
  return (process.env.SMTP_HOST || "").trim() ? "env" : "none";
}

// ------------------------------------------------------------ SMTP wire ---

const SMTP_TIMEOUT_MS = 15_000;

class SmtpError extends Error {}

/** Klien SMTP minimal: EHLO → STARTTLS (bila plain + ditawarkan) → AUTH → kirim. */
export async function sendMailSmtp(
  cfg: SmtpConfig,
  mail: { to: string; subject: string; text: string },
): Promise<void> {
  const lines: string[] = [];
  const connectSocket: () => Promise<net.Socket> = () =>
    new Promise((resolve, reject) => {
      const sock = cfg.secure
        ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
        : net.connect({ host: cfg.host, port: cfg.port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new SmtpError(`SMTP connect to ${cfg.host}:${cfg.port} timed out`));
      }, SMTP_TIMEOUT_MS);
      sock.once("connect", () => { clearTimeout(timer); resolve(sock); });
      sock.once("secureConnect", () => { clearTimeout(timer); resolve(sock); });
      sock.once("error", (err) => { clearTimeout(timer); reject(new SmtpError(`SMTP connect failed: ${(err as Error).message}`)); });
    });

  let sock = await connectSocket();
  let buf = "";
  const waiters: Array<{ test: (line: string) => boolean; resolve: (line: string) => void; reject: (e: Error) => void }> = [];
  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      lines.push(line);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].test(line)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(line);
        }
      }
    }
  };
  sock.on("data", onData);

  const readReply = (code: string, what: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new SmtpError(`SMTP timeout waiting for ${what}`)), SMTP_TIMEOUT_MS);
      waiters.push({
        test: (line) => line.startsWith(code),
        resolve: (line) => { clearTimeout(timer); resolve(line); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });

  const cmd = async (text: string, code: string, what: string): Promise<string> => {
    sock.write(text + "\r\n");
    const line = await readReply(code, what);
    if (!line.startsWith(code)) throw new SmtpError(`SMTP ${what} failed: ${line}`);
    return line;
  };

  try {
    await readReply("220", "greeting");
    const ehlo = await cmd(`EHLO ${config.publicUrlHost || "sbgit"}`, "250", "EHLO");
    const caps = lines.join("\n");
    void ehlo;
    if (!cfg.secure && /STARTTLS/i.test(caps)) {
      await cmd("STARTTLS", "220", "STARTTLS");
      // Upgrade socket yang sama ke TLS.
      const upgraded = tls.connect({ socket: sock as net.Socket, host: cfg.host, servername: cfg.host });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new SmtpError("SMTP STARTTLS timed out")), SMTP_TIMEOUT_MS);
        upgraded.once("secureConnect", () => { clearTimeout(timer); resolve(); });
        upgraded.once("error", (err) => { clearTimeout(timer); reject(err); });
      });
      sock.removeListener("data", onData);
      sock = upgraded as unknown as net.Socket;
      sock.on("data", onData);
      await cmd(`EHLO ${config.publicUrlHost || "sbgit"}`, "250", "EHLO after STARTTLS");
    }
    if (cfg.username) {
      const authLine = await cmd("AUTH LOGIN", "334", "AUTH LOGIN");
      void authLine;
      await cmd(Buffer.from(cfg.username, "utf8").toString("base64"), "334", "AUTH username");
      await cmd(Buffer.from(cfg.password, "utf8").toString("base64"), "235", "AUTH password");
    }
    const fromAddr = cfg.from.match(/<([^>]+)>/)?.[1] || cfg.from;
    await cmd(`MAIL FROM:<${fromAddr}>`, "250", "MAIL FROM");
    await cmd(`RCPT TO:<${mail.to}>`, "250", "RCPT TO");
    await cmd("DATA", "354", "DATA");
    const date = new Date().toUTCString();
    const safeSubject = mail.subject.replace(/[\r\n]+/g, " ");
    const data =
      `From: ${cfg.from}\r\nTo: ${mail.to}\r\nSubject: ${safeSubject}\r\nDate: ${date}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n\r\n` +
      mail.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..") +
      "\r\n.\r\n";
    sock.write(data);
    const done = await readReply("250", "message accepted");
    if (!done.startsWith("250")) throw new SmtpError(`SMTP message rejected: ${done}`);
    try { sock.write("QUIT\r\n"); } catch { /* abaikan */ }
  } finally {
    try { sock.destroy(); } catch { /* abaikan */ }
  }
}

// ------------------------------------------------------- delivery driver ---

export interface NotificationMail {
  id: string;
  userId: string;
  reason: string;
  title: string;
  url?: string | null;
}

async function logDelivery(d: {
  userId: string;
  notificationId?: string | null;
  toEmail: string;
  subject: string;
  status: "sent" | "failed" | "skipped_no_smtp" | "skipped_disabled";
  error?: string;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO email_deliveries (user_id, notification_id, to_email, subject, status, error)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [d.userId, d.notificationId || null, d.toEmail, d.subject, d.status, d.error || ""],
    );
  } catch {
    // Log pengiriman tidak boleh menggagalkan apa pun.
  }
}

function publicLink(url: string | null | undefined): string {
  if (!url) return "";
  if (url.startsWith("http")) return url;
  const base = (config.publicUrl || "").replace(/\/$/, "");
  if (base) return base + "/#" + url.replace(/^\/api\/v1\//, "/").replace(/^\//, "");
  return url;
}

/**
 * Kirim email untuk satu notifikasi in-app. TIDAK PERNAH throw —
 * pemanggil (notify) memanggilnya fire-and-forget supaya SMTP yang
 * lambat/rusak tidak memblokir pembuatan issue/PR/komentar.
 */
export async function deliverEmailForNotification(n: NotificationMail): Promise<void> {
  const subject = `[SB Git] ${n.title}`;
  let userEmail = "";
  try {
    const { rows } = await pool.query("SELECT email FROM users WHERE id=$1", [n.userId]);
    if (!rows.length) return;
    userEmail = rows[0].email as string;
  } catch {
    return;
  }
  const prefs = await getEmailPrefs(n.userId);
  if (!prefs.email_enabled || prefs.events[n.reason] === false) {
    await logDelivery({ userId: n.userId, notificationId: n.id, toEmail: userEmail, subject, status: "skipped_disabled" });
    return;
  }
  const cfg = await getSmtpConfig();
  if (!cfg) {
    await logDelivery({ userId: n.userId, notificationId: n.id, toEmail: userEmail, subject, status: "skipped_no_smtp" });
    return;
  }
  const link = publicLink(n.url);
  const text =
    `${n.title}\n\n` +
    `Reason: ${n.reason}\n` +
    (link ? `Open it: ${link}\n\n` : "\n") +
    `You are receiving this because you enabled email notifications for "${n.reason}" in your SB Git notification settings.\n` +
    `To stop these emails, open Settings → Notifications and turn the event off.\n`;
  try {
    await sendMailSmtp(cfg, { to: userEmail, subject, text });
    await logDelivery({ userId: n.userId, notificationId: n.id, toEmail: userEmail, subject, status: "sent" });
  } catch (err) {
    await logDelivery({
      userId: n.userId, notificationId: n.id, toEmail: userEmail, subject, status: "failed",
      error: (err as Error).message.slice(0, 500),
    });
  }
}
