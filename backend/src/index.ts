import * as fs from "fs";
import * as path from "path";
import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { config, loadEnv, tlsFiles } from "./env";
import { pool } from "./db";
import { runMigrations } from "./migrate";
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
import { startDomainSync } from "./domains/domain-sync";
import { handlePagesByHostname } from "./domains/host";
import { registerOrgRoutes } from "./routes/orgs";
import { registerDiscussionRoutes } from "./routes/discussions";
import { registerGistRoutes } from "./routes/gists";
import { registerSecurityRoutes } from "./routes/security";
import { contentTypeFor } from "./util";

loadEnv();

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
    return { ok: true, service: "sbgit", version: "0.1.0", db };
  });

  // Git smart HTTP transport (registered before the API routes so the
  // /:owner/:repo.git paths are never shadowed by a catch-all).
  registerGitRoutes(app);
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
  registerGistRoutes(app);
  registerSecurityRoutes(app);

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

async function main(): Promise<void> {
  await runMigrations();
  const app = buildApp();
  await app.listen({ port: config.port, host: config.host });
  startDomainSync(); // cron tiap 5 menit + backoff; no-op bila env provider kosong
  // eslint-disable-next-line no-console
  console.log(`[sbgit] HTTP listening on http://${config.host}:${config.port}`);

  const tls = tlsFiles();
  if (tls) {
    // Second app instance with the same routes, served over TLS.
    // trustProxy: see buildApp — same shared-bucket rate-limit problem.
    const httpsApp = Fastify({
      logger: false,
      trustProxy: true,
      bodyLimit: 50 * 1024 * 1024,
      https: {
        key: fs.readFileSync(tls.key),
        cert: fs.readFileSync(tls.cert),
      },
    });
    registerHttpsRoutes(httpsApp);
    await httpsApp.listen({ port: config.httpsPort, host: config.host });
    // eslint-disable-next-line no-console
    console.log(`[sbgit] HTTPS listening on https://${config.host}:${config.httpsPort}`);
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
  app.get("/health", async () => ({ ok: true, service: "sbgit", version: "0.1.0", db: true }));
  registerGitRoutes(app);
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
