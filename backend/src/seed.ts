import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as bcrypt from "bcryptjs";
import { pool } from "./db";
import { runMigrations } from "./migrate";
import { createBareRepo, repoDiskPath } from "./git";
import { run, runOk } from "./util";

const WORKSPACE = path.resolve(__dirname, "..", "..", "..");
const FORGEBASE_SRC = path.join(WORKSPACE, "forgebase");
const CLOUDFLARE_REPORT = path.join(
  WORKSPACE,
  "research_notes",
  "cloudflare-how-it-works-20261201-1935",
  "report.md",
);

const EXCLUDE_DIRS = new Set(["node_modules", "dist", ".git", "data", ".next", "coverage"]);
const EXCLUDE_FILES = new Set([".env", ".env.local"]);

function copyTree(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    if (entry.isFile() && EXCLUDE_FILES.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

async function ensureUser(email: string, password: string) {
  const existing = await pool.query("SELECT * FROM users WHERE username='sbmedia'");
  if (existing.rows[0]) {
    // Ronde 4, TINGGI-2: akun seed sbmedia adalah pengguna biasa —
    // cabut is_admin bila seed lama masih memilikinya (akun + repo
    // tetap dipertahankan, hanya hak istimewa situs yang dicabut).
    if (existing.rows[0].is_admin) {
      await pool.query("UPDATE users SET is_admin=false WHERE username='sbmedia'");
      existing.rows[0].is_admin = false;
    }
    // eslint-disable-next-line no-console
    console.log("[seed] user sbmedia already exists, reusing it");
    return existing.rows[0];
  }
  const hash = await bcrypt.hash(password, 12);
  const r = await pool.query(
    `INSERT INTO users (username, email, password_hash, bio, is_admin)
     VALUES ('sbmedia', $1, $2, 'SB Media — the account that owns the SB Git seed repositories.', FALSE)
     RETURNING *`,
    [email, hash],
  );
  // eslint-disable-next-line no-console
  console.log("[seed] created user sbmedia");
  return r.rows[0];
}

async function ensureRepoRow(
  ownerId: string,
  name: string,
  description: string,
): Promise<{ id: string; exists: boolean }> {
  const existing = await pool.query("SELECT id FROM repos WHERE owner_id=$1 AND name=$2", [ownerId, name]);
  if (existing.rows[0]) return { id: existing.rows[0].id, exists: true };
  const r = await pool.query(
    "INSERT INTO repos (owner_id, name, description, visibility, default_branch) VALUES ($1,$2,$3,'public','main') RETURNING id",
    [ownerId, name, description],
  );
  return { id: r.rows[0].id, exists: false };
}

async function pushWorkTree(
  barePath: string,
  workDir: string,
  authorName: string,
  authorEmail: string,
  message: string,
): Promise<void> {
  await run("git", ["init", "--initial-branch=main", workDir]);
  await run("git", ["-C", workDir, "config", "user.name", authorName]);
  await run("git", ["-C", workDir, "config", "user.email", authorEmail]);
  await run("git", ["-C", workDir, "add", "-A"]);
  const status = await runOk("git", ["-C", workDir, "status", "--porcelain"]);
  if (!status.stdout.trim()) {
    // eslint-disable-next-line no-console
    console.log("[seed] nothing to commit in", workDir);
    return;
  }
  await run("git", ["-C", workDir, "commit", "-m", message]);
  await run("git", ["-C", workDir, "push", barePath, "HEAD:refs/heads/main"]);
}

async function main(): Promise<void> {
  const email = process.env.SBGIT_ADMIN_EMAIL;
  const password = process.env.SBGIT_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error(
      "SBGIT_ADMIN_EMAIL and SBGIT_ADMIN_PASSWORD must be set in the environment to seed SB Git (no default password is used).",
    );
  }
  if (password.length < 8) {
    throw new Error("SBGIT_ADMIN_PASSWORD must be at least 8 characters");
  }
  await runMigrations();
  const user = await ensureUser(email, password);

  // --- sbmedia/forgebase: import the ForgeBase working tree ---
  const fb = await ensureRepoRow(
    user.id,
    "forgebase",
    "ForgeBase — self-hosted Backend-as-a-Service (imported working tree).",
  );
  if (fb.exists) {
    // eslint-disable-next-line no-console
    console.log("[seed] repo sbmedia/forgebase already exists, skipping import");
  } else {
    const barePath = await createBareRepo("sbmedia", "forgebase");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-seed-forgebase-"));
    try {
      // On Railway / any host where this repo was deployed alone, the
      // ForgeBase source tree is not next to it — skip the import instead
      // of crashing the seed. The repo stays as an empty bare repo that
      // the owner can push to; the seed must never block startup.
      if (!fs.existsSync(FORGEBASE_SRC)) {
        // eslint-disable-next-line no-console
        console.log(
          `[seed] ForgeBase source not found at ${FORGEBASE_SRC} — skipping import (repo sbmedia/forgebase stays empty until pushed)`,
        );
      } else {
        // eslint-disable-next-line no-console
        console.log("[seed] copying ForgeBase working tree (excluding node_modules, dist, .git, data)...");
        copyTree(FORGEBASE_SRC, tmp);
        await pushWorkTree(barePath, tmp, "sbmedia", email, "Import ForgeBase working tree");
        // eslint-disable-next-line no-console
        console.log("[seed] repo sbmedia/forgebase imported");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // --- sbmedia/sb-cloud: honest status + Cloudflare research ---
  const sc = await ensureRepoRow(
    user.id,
    "sb-cloud",
    "SB Cloud — status and research notes (built in parallel in another chat).",
  );
  if (sc.exists) {
    // eslint-disable-next-line no-console
    console.log("[seed] repo sbmedia/sb-cloud already exists, skipping");
  } else {
    const barePath = await createBareRepo("sbmedia", "sb-cloud");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-seed-sbcloud-"));
    try {
      const readme = `# SB Cloud\n\nSB Cloud is being built in parallel in another chat.\n\nThis repository holds the current status and research notes while that work is in progress:\n\n- \`docs/cloudflare-report.md\` — research summary: how Cloudflare works (report dated 2026-12-01).\n- \`docs/STATUS.md\` — what exists so far and what is still planned.\n\nNothing here is a finished product yet. When the parallel build lands, this repository will be updated to match it.\n`;
      const status = `# SB Cloud — status\n\n- State: research + planning. The implementation is being built in parallel in another chat.\n- This repo currently contains the Cloudflare research report (see \`docs/cloudflare-report.md\`) and this status note.\n- No service, deployment, or API is live from this repository yet.\n`;
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "README.md"), readme);
      fs.writeFileSync(path.join(tmp, "docs", "STATUS.md"), status);
      if (fs.existsSync(CLOUDFLARE_REPORT)) {
        fs.copyFileSync(CLOUDFLARE_REPORT, path.join(tmp, "docs", "cloudflare-report.md"));
      } else {
        fs.writeFileSync(
          path.join(tmp, "docs", "cloudflare-report.md"),
          "# Cloudflare research report\n\nThe research report was not found at the expected path when this seed ran.\n",
        );
      }
      await pushWorkTree(barePath, tmp, "sbmedia", email, "Initial commit: status + Cloudflare research");
      // eslint-disable-next-line no-console
      console.log("[seed] repo sbmedia/sb-cloud created");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // eslint-disable-next-line no-console
  console.log("[seed] done. Bare repos in", repoDiskPath("sbmedia", "forgebase"));
}

if (require.main === module) {
  main()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[seed] failed:", (err as Error).message);
      pool.end().finally(() => process.exit(1));
    });
}
