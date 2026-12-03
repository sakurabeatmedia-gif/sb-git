import * as fs from "fs";
import * as path from "path";
import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { config, loadEnv, tlsFiles } from "./env";
import { pool } from "./db";
import { runMigrations } from "./migrate";
import { ensureSharedHooks } from "./git";
import { registerAuthRoutes } from "./routes/auth";
import { registerRepoRoutes } from "./routes/repos";
import { registerGitRoutes } from "./routes/git";
import { registerUserRoutes } from "./routes/users";
import { registerIssueRoutes } from "./routes/issues";
import { registerPrRoutes } from "./routes/prs";
import { registerActionRoutes } from "./routes/actions";
import { registerCollabRoutes } from "./routes/collab";
import { registerWikiRoutes } from "./routes/wiki";
import { registerReleaseRoutes } from "./routes/releases";
import { registerProjectRoutes } from "./routes/projects";
import { registerInsightsRoutes } from "./routes/insights";
import { registerSettingsRoutes } from "./routes/settings";
import { registerDomainRoutes } from "./routes/domains";
import { servePagesRepo } from "./routes/repos";
import { startDomainSync, getDomainSyncStatus } from "./domains/domain-sync";
import { startActionsScheduler } from "./actions-scheduler";
import { handlePagesByHostname, rawHost, siteNotFoundHtml } from "./domains/host";
import { registerOrgRoutes } from "./routes/orgs";
import { registerDiscussionRoutes } from "./routes/discussions";
import { registerReactionRoutes } from "./routes/reactions";
import { registerTemplateRoutes } from "./routes/templates";
import { registerGistRoutes } from "./routes/gists";
import { registerSecurityRoutes } from "./routes/security";
import { registerGraphqlRoutes } from "./routes/graphql";
import { registerSecurityScanRoutes } from "./routes/security-scan";
import { registerSshInfoRoute, startSshServer } from "./ssh";
import { contentTypeFor } from "./util";

loadEnv();

/**
 * Commit yang sedang jalan — Railway menyetel RAILWAY_GIT_COMMIT_SHA
 * tiap deploy (GAP-13, audit domain 2026-12-03): supaya deployment live
 * bisa dicocokkan dengan repo tanpa tebak-tebakan (GET /health ->
 * commit). GIT_COMMIT adalah fallback untuk deploy non-Railway.
 */
function runningCommit(): string | null {
  return process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || null;
}

export function buildApp(): FastifyInstance {
  // trustProxy: Railway terminates TLS and forwards the real client IP in
  // X-Forwarded-For. Without it, req.ip is the Railway proxy for every
  // user, so the global rate limit (300 req/min) is shared by ALL users
  // and git clone/push eats the same bucket -> mass 429.
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 50 * 1024 * 1024 });

  app.register(cors, { origin: true, credentials: true });
  app.register(rateLimit, {
    global: true,
    max: config.rateLimitGlobal,
    timeWindow: "1 minute",
    errorResponseBuilder: () => ({ error: "Too many requests, slow down" }),
  });

  app.get("/health", async () => {
    let db = false;
    try {
      await pool.query("SELECT 1");
      db = true;
    } catch {
      db = false;
    }
    // domain_sync (GAP-7): token terpasang? siklus terakhir kapan?
    // berapa domain pending? — supaya sync yang mati ketahuan dari luar.
    return { ok: true, service: "sbgit", version: "0.1.0", db, commit: runningCommit(), domain_sync: await getDomainSyncStatus() };
  });

  // Git smart HTTP transport (registered before the API routes so the
  // /:owner/:repo.git paths are never shadowed by a catch-all).
  registerGitRoutes(app);
  registerSshInfoRoute(app);
  registerAuthRoutes(app);
  registerRepoRoutes(app);
  registerUserRoutes(app);

  // COLLAB ROUTES — appended by collab agent
  // (issues, pull requests, actions, discussions, gists, orgs,
  // notifications, search, wiki, releases, projects, insights,
  // settings, security). The collab agent appends its registrations
  // below this line; do not remove this marker.
  registerIssueRoutes(app);
  registerPrRoutes(app);
  registerActionRoutes(app);
  registerCollabRoutes(app);
  registerWikiRoutes(app);
  registerReleaseRoutes(app);
  registerProjectRoutes(app);
  registerInsightsRoutes(app);
  registerSettingsRoutes(app);
  registerDomainRoutes(app);
  registerOrgRoutes(app);
  registerDiscussionRoutes(app);
  registerReactionRoutes(app);
  registerTemplateRoutes(app);
  registerGistRoutes(app);
  registerSecurityRoutes(app);
  registerGraphqlRoutes(app);
  registerSecurityScanRoutes(app);

  // Dashboard: serve dashboard/dist when it has been built. Until the
  // dashboard agent builds it, / answers with a short JSON note.
  const distDir = path.resolve(__dirname, "..", "..", "dashboard", "dist");
  const indexHtml = path.join(distDir, "index.html");
  app.get("/*", async (req, reply) => {
    const urlPath = (req.raw.url || "/").split("?")[0];
    // Pages by hostname (domain custom + wildcard subdomain): hostname
    // non-aplikasi dilayani sebagai Pages di sini — SEBELUM guard /api/
    // di bawah, karena situs statis boleh punya file di path /api/... .
    // Hostname aplikasi (git.sbmedia.my.id / localhost / origin) jatuh
    // ke false dan lanjut ke alur dashboard biasa. Hostname Pages yang
    // tidak resolve dijawab 404 HTML bermerek SB Git, bukan repo acak.
    if (await handlePagesByHostname(req, reply, servePagesRepo)) return;
    if (urlPath.startsWith("/api/") || urlPath.startsWith("/pages/") || urlPath === "/health") {
      return reply.code(404).send({ error: "Not found" });
    }
    if (!fs.existsSync(indexHtml)) {
      if (urlPath === "/" || urlPath === "") {
        return reply.send({
          service: "sbgit",
          version: "0.1.0",
          dashboard: "not built yet — run `npm run build` in dashboard/",
          api_docs: "/docs/API.md (in the repo) and GET /health",
        });
      }
      return reply.code(404).send({ error: "Not found" });
    }
    const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.replace(/^\/+/, ""));
    const file = path.join(distDir, rel);
    if (!file.startsWith(distDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return reply.type("text/html; charset=utf-8").send(fs.readFileSync(indexHtml));
    }
    return reply.type(contentTypeFor(file)).send(fs.readFileSync(file));
  });

  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode || 500;
    if (status >= 500) {
      // eslint-disable-next-line no-console
      console.error("[sbgit]", err);
    }
    const message = err instanceof Error ? err.message : "Internal error";
    reply.code(status >= 400 ? status : 500).send({ error: message });
  });

  return app;
}

/**
 * Service Pages-only (PAGES_SERVICE=1, jalur A — pisah service Railway,
 * docs/pages-service-split.md). Binary yang sama, tanpa satu pun route
 * dashboard/API/git: hanya /health + host-routing Pages. Dipilih karena
 * host-routing (domains/host.ts) sudah mengisolasi Pages dari aplikasi —
 * service penuh juga bisa jalan di service kedua, tapi itu membiarkan
 * seluruh permukaan API/git hidup di service yang tidak membutuhkannya
 * (dan Actions runner + domain-sync akan jalan ganda). Mode ini membuat
 * service Pages kecil, dan satu-satunya perilaku barunya adalah
 * penanganan eksplisit host aplikasi (lihat di bawah).
 *
 * Perilaku per Host (efektif, setelah aturan edge-secret di host.ts):
 *  - <owner>-<repo>.pages.sbmedia.my.id / domain custom aktif
 *    -> konten Pages repo itu (sama seperti service aplikasi).
 *  - Host tak dikenal / pages-origin tanpa header edge / apex
 *    pages.sbmedia.my.id -> 404 HTML bermerek SB Git.
 *  - git.sbmedia.my.id -> 308 ke https://git.sbmedia.my.id + path yang
 *    sama. Dipilih redirect (bukan 404) karena pengunjung yang mengetik
 *    host aplikasi di service Pages hampir pasti mencari aplikasinya;
 *    redirect mempertahankan path+query. Bukan dashboard: service ini
 *    memang tidak menyajikan dashboard.
 */
export function buildPagesApp(): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 50 * 1024 * 1024 });
  registerPagesOnlyRoutes(app);
  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode || 500;
    if (status >= 500) {
      // eslint-disable-next-line no-console
      console.error("[sbgit-pages]", err);
    }
    const message = err instanceof Error ? err.message : "Internal error";
    reply.code(status >= 400 ? status : 500).send({ error: message });
  });
  return app;
}

/** Route service Pages-only; dipakai buildPagesApp + listener HTTPS lokal. */
function registerPagesOnlyRoutes(app: FastifyInstance): void {
  app.register(cors, { origin: true, credentials: true });
  app.register(rateLimit, {
    global: true,
    max: config.rateLimitGlobal,
    timeWindow: "1 minute",
    errorResponseBuilder: () => ({ error: "Too many requests, slow down" }),
  });

  app.get("/health", async () => {
    let db = false;
    try {
      await pool.query("SELECT 1");
      db = true;
    } catch {
      db = false;
    }
    // service "sbgit-pages" (bukan "sbgit") supaya healthcheck/log bisa
    // membedakan service Pages dari service aplikasi. domain_sync di sini
    // selalu enabled=false — worker itu hanya jalan di service aplikasi.
    return { ok: true, service: "sbgit-pages", version: "0.1.0", db, commit: runningCommit(), domain_sync: await getDomainSyncStatus() };
  });

  app.get("/*", async (req, reply) => {
    if (await handlePagesByHostname(req, reply, servePagesRepo)) return;
    const host = rawHost(req);
    if (host === "git.sbmedia.my.id") {
      const rawUrl = req.raw.url || "/";
      return reply.code(308).header("Location", `https://git.sbmedia.my.id${rawUrl}`).send();
    }
    return reply.code(404).type("text/html; charset=utf-8").send(siteNotFoundHtml(host));
  });
}

async function main(): Promise<void> {
  await runMigrations();
  // Shared git hooks (pre-receive + post-receive/Actions triggers) live
  // outside any repo; install/refresh them at startup so repos created
  // before the post-receive hook existed get it too. Best-effort: a
  // hook install failure must not stop the server.
  try { ensureSharedHooks(); } catch { /* hooks install at repo creation as fallback */ }
  const app = config.pagesService ? buildPagesApp() : buildApp();
  await app.listen({ port: config.port, host: config.host });
  if (config.pagesService) {
    // Service Pages tidak menjalankan domain-sync: service aplikasi
    // adalah satu-satunya pemilik worker itu (polling ganda memboroskan
    // rate limit provider; advisory lock 727271 hanya pengaman darurat).
    // eslint-disable-next-line no-console
    console.log("[sbgit] PAGES_SERVICE=1 — Pages-only mode: domain-sync tidak dijalankan (dimiliki service aplikasi)");
  } else {
    startDomainSync(); // cron tiap 5 menit + backoff; no-op bila env provider kosong
    // Actions `on: schedule` (cron) — interval tiap menit, dedupe per
    // slot UTC; no-op bila ACTIONS_SCHEDULE_ENABLED=0. Service
    // Pages-only tidak menjalankannya (seperti domain-sync di atas):
    // service aplikasi adalah satu-satunya pemilik worker itu.
    try { startActionsScheduler(); } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[sbgit] WARNING: Actions scheduler failed to start (${(err as Error).message}) — continuing without scheduled workflows`);
    }
  }
  // eslint-disable-next-line no-console
  console.log(`[sbgit] HTTP listening on http://${config.host}:${config.port}`);

  // Git-over-SSH (ronde 6, G-1): listener sekunder seperti HTTPS —
  // bila gagal (mis. port sudah dipakai), server TIDAK boleh mati;
  // HTTP sudah jalan dan tetap melayani. Dilewati di mode Pages-only
  // (service itu tidak punya git transport sama sekali).
  if (!config.pagesService) {
    try {
      await startSshServer();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[sbgit] WARNING: SSH server failed to start (${(err as Error).message}) — continuing with HTTP only`,
      );
    }
  }

  const tls = tlsFiles();
  if (tls) {
    // Second app instance with the same routes, served over TLS.
    // trustProxy: see buildApp — same shared-bucket rate-limit problem.
    // Listener HTTPS ini SEKUNDER: bila gagal (mis. port 3443 sudah
    // dipakai proses lain / EADDRINUSE), server TIDAK boleh mati —
    // HTTP sudah jalan dan tetap melayani; kegagalan ini hanya warning
    // di log (Tim SB Git Lanjutan, ronde 3, item 2).
    try {
      const httpsApp = Fastify({
        logger: false,
        trustProxy: true,
        bodyLimit: 50 * 1024 * 1024,
        https: {
          key: fs.readFileSync(tls.key),
          cert: fs.readFileSync(tls.cert),
        },
      });
      if (config.pagesService) registerPagesOnlyRoutes(httpsApp);
      else registerHttpsRoutes(httpsApp);
      await httpsApp.listen({ port: config.httpsPort, host: config.host });
      // eslint-disable-next-line no-console
      console.log(`[sbgit] HTTPS listening on https://${config.host}:${config.httpsPort}`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[sbgit] WARNING: HTTPS listener failed (${(err as Error).message}) — continuing with HTTP only on http://${config.host}:${config.port}`,
      );
    }
  } else {
    // eslint-disable-next-line no-console
    console.log("[sbgit] no TLS cert/key found (data/tls/cert.pem + key.pem) — HTTPS listener disabled; run scripts/gen-local-cert.sh for local HTTPS tests");
  }
}

/** Register the same routes onto an HTTPS Fastify instance. */
function registerHttpsRoutes(app: FastifyInstance): void {
  app.register(cors, { origin: true, credentials: true });
  app.register(rateLimit, {
    global: true,
    max: config.rateLimitGlobal,
    timeWindow: "1 minute",
    errorResponseBuilder: () => ({ error: "Too many requests, slow down" }),
  });
  app.get("/health", async () => ({ ok: true, service: "sbgit", version: "0.1.0", db: true, commit: runningCommit() }));
  registerGitRoutes(app);
  registerSshInfoRoute(app);
  registerAuthRoutes(app);
  registerRepoRoutes(app);
  registerUserRoutes(app);
  // COLLAB ROUTES — appended by collab agent
  registerIssueRoutes(app);
  registerPrRoutes(app);
  registerActionRoutes(app);
  registerCollabRoutes(app);
  registerWikiRoutes(app);
  registerReleaseRoutes(app);
  registerProjectRoutes(app);
  registerInsightsRoutes(app);
  registerSettingsRoutes(app);
  registerDomainRoutes(app);
  registerOrgRoutes(app);
  registerDiscussionRoutes(app);
  registerGistRoutes(app);
  registerSecurityRoutes(app);
  registerGraphqlRoutes(app);
  registerSecurityScanRoutes(app);

  // Pages by hostname di HTTPS lokal. Instance ini tidak punya dashboard,
  // jadi hostname aplikasi dijawab 404 biasa (callNotFound aman di sini).
  app.get("/*", async (req, reply) => {
    if (await handlePagesByHostname(req, reply, servePagesRepo)) return;
    return reply.callNotFound();
  });
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error("[sbgit] failed to start:", (err as Error).message);
    process.exit(1);
  });
}
