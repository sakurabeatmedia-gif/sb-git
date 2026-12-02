/**
 * SB Git — Actions runner (collab agent).
 * Usage: RUNNER_TOKEN=<token> npm run runner
 * Polls GET /api/v1/actions/jobs/next, checks out the run's ref into a
 * work dir, runs steps, streams logs, completes the job.
 * Supported steps: `run:` (shell via bash) and `uses:` for the built-in
 * actions below. Any other `uses:` fails the step with a clear message
 * — the GitHub Actions catalogue is NOT claimed.
 * Built-ins (ronde 6):
 *  - actions/checkout — repository already checked out by the runner.
 *  - actions/setup-node — system node, version logged honestly.
 *  - actions/setup-python — system python3 (or pythonX.Y when that
 *    binary exists); requested version logged honestly.
 *  - actions/cache — real local cache: tarballs keyed by `key` under
 *    ACTIONS_CACHE_DIR, restored on exact key or `restore-keys`
 *    prefix, saved at job end when there was no exact hit.
 *  - actions/upload-artifact — files copied to the artifact store
 *    (ACTIONS_ARTIFACTS_DIR/<run>/<name>/); listed + downloadable
 *    from the run page.
 *  - actions/download-artifact — same-run artifacts only (a different
 *    run-id fails with a clear message); single artifact lands
 *    directly in `path`, all artifacts land in `path/<name>/`.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { loadEnv, config, decryptSecret } from "./collab-shared";
import { parseWorkflow } from "./workflow-parse";
import { resolveArtifactPaths, hashFilesInDir } from "./actions-runner-util";

loadEnv();

const execFileAsync = promisify(execFile);
const BASE = (process.env.PUBLIC_URL || `http://127.0.0.1:${config.port}`).replace(/\/$/, "");
const TOKEN = process.env.RUNNER_TOKEN || config.runnerToken;
const POLL_MS = Number(process.env.RUNNER_POLL_MS || 5000);

if (!TOKEN) {
  console.error("[runner] RUNNER_TOKEN is not set — set it to the same value as the backend's RUNNER_TOKEN.");
  process.exit(1);
}

interface JobPayload {
  id: string; name: string; run_id: string; repo_id: string; repo: string;
  workflow_path: string; ref: string; event: string;
  inputs: Record<string, unknown>; head_sha: string | null;
  secrets: { name: string; encrypted_value: string }[];
  variables: { name: string; value: string }[];
}

async function api(pathname: string, method: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Runner-Token": TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`API ${method} ${pathname} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function mask(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join("***");
  return out;
}

/** Interpolate ${{ inputs.x }}, ${{ vars.X }}, ${{ secrets.X }},
 * ${{ runner.os }} and ${{ hashFiles('pattern') }} in a step's run:/
 * env text. Plain $VAR expansion is left to bash. hashFiles needs the
 * work dir; without it the expression is left as-is. */
function interp(
  text: string,
  inputs: Record<string, unknown>,
  vars: Record<string, string>,
  secrets: Record<string, string>,
  workDir?: string,
): string {
  let out = text
    .replace(/\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/g, (_m, k) => String(inputs[k] ?? ""))
    .replace(/\$\{\{\s*vars\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => vars[k] ?? "")
    .replace(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => secrets[k] ?? "")
    .replace(/\$\{\{\s*runner\.os\s*\}\}/g, "Linux");
  if (workDir) {
    out = out.replace(/\$\{\{\s*hashFiles\(\s*['"]([^'"]+)['"]\s*\)\s*\}\}/g, (_m, pat) => {
      try { return hashFilesInDir(workDir, pat); } catch { return ""; }
    });
  }
  return out;
}

// ------------------------------------------------------------------ //
// actions/cache store: one tarball per exact key + a manifest.       //
// Single local runner, jobs run sequentially, so plain read-modify-  //
// write of the manifest is enough; no locking is claimed.            //
// ------------------------------------------------------------------ //

interface CacheManifestEntry { key: string; file: string; size: number; createdAt: string }
function cacheManifestPath(): string { return path.join(config.actionsCacheDir, "manifest.json"); }
function readCacheManifest(): CacheManifestEntry[] {
  try {
    const raw = fs.readFileSync(cacheManifestPath(), "utf8");
    const parsed = JSON.parse(raw) as { entries?: CacheManifestEntry[] };
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch { return []; }
}
function writeCacheManifest(entries: CacheManifestEntry[]): void {
  fs.mkdirSync(config.actionsCacheDir, { recursive: true });
  fs.writeFileSync(cacheManifestPath(), JSON.stringify({ entries }, null, 2));
}
function cacheFileForKey(key: string): string {
  return path.join(config.actionsCacheDir, `${crypto.createHash("sha1").update(key).digest("hex")}.tar.gz`);
}
function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

async function runJob(job: JobPayload): Promise<void> {
  const secretValues: string[] = [];
  const secretEnv: Record<string, string> = {};
  for (const s of job.secrets || []) {
    try {
      const v = decryptSecret(s.encrypted_value);
      secretValues.push(v);
      secretEnv[s.name] = v;
    } catch { /* skip undecryptable secret, log below */ }
  }
  const varEnv: Record<string, string> = {};
  for (const v of job.variables || []) varEnv[v.name] = v.value;

  const lines: string[] = [];
  const log = async (text: string) => {
    const masked = mask(text, secretValues);
    lines.push(masked);
    if (lines.length >= 20) {
      const chunk = lines.splice(0, lines.length);
      await api(`/api/v1/actions/jobs/${job.id}/logs`, "POST", { lines: chunk }).catch(() => undefined);
    }
    process.stdout.write(masked + "\n");
  };
  const flush = async () => {
    if (lines.length) {
      const chunk = lines.splice(0, lines.length);
      await api(`/api/v1/actions/jobs/${job.id}/logs`, "POST", { lines: chunk }).catch(() => undefined);
    }
  };

  const workDir = path.join(config.runnerWorkDir, job.run_id, job.id.replace(/[^A-Za-z0-9-]/g, "_"));
  let conclusion = "success";
  // actions/cache: keys with no exact hit are saved at job end (even
  // when a later step fails — like the real cache action's post step).
  const pendingCacheSaves: Array<{ key: string; paths: string }> = [];
  try {
    await log(`[runner] job ${job.name} run ${job.run_id} repo ${job.repo} ref ${job.ref}`);
    await fs.promises.mkdir(config.runnerWorkDir, { recursive: true });
    await fs.promises.rm(workDir, { recursive: true, force: true });
    await fs.promises.mkdir(workDir, { recursive: true });
    // Bare repo: repo org hidup di <reposDir>/orgs/<org>/<repo>.git
    // (skema item 4, ronde 3); job hanya membawa string "owner/repo"
    // tanpa org_id, jadi pilih kandidat yang benar-benar ada di disk
    // (baru dulu, lalu lama). Bila keduanya tidak ada, pakai path lama
    // supaya error clone-nya tetap menjelaskan lokasi yang dicari.
    const [jobOwner, jobRepo] = job.repo.split("/");
    const bareCandidates = [
      path.join(config.reposDir, "orgs", jobOwner, `${jobRepo}.git`),
      path.join(config.reposDir, jobOwner, `${jobRepo}.git`),
    ];
    const bare = bareCandidates.find((p) => fs.existsSync(p)) || bareCandidates[1];
    await execFileAsync("git", ["clone", "--quiet", bare, workDir]);
    const refName = job.ref.startsWith("refs/") ? job.ref.replace(/^refs\/heads\//, "") : job.ref;
    await execFileAsync("git", ["checkout", "--quiet", job.head_sha || refName], { cwd: workDir }).catch(async () => {
      await execFileAsync("git", ["checkout", "--quiet", refName], { cwd: workDir });
    });
    await log(`[runner] checked out ${job.head_sha || refName}`);

    const wfRaw = await fs.promises.readFile(path.join(workDir, job.workflow_path), "utf8");
    const wf = parseWorkflow(wfRaw);
    const jobDef = wf.jobs.find((j) => (j.name || j.id) === job.name) || wf.jobs[0];
    if (!jobDef) throw new Error(`job ${job.name} not found in workflow file`);
    const inputs = job.inputs || {};
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      ...varEnv, ...secretEnv,
      GITHUB_REF: job.ref, GITHUB_EVENT_NAME: job.event,
      GITHUB_REPOSITORY: job.repo, GITHUB_RUN_ID: job.run_id,
      GITHUB_SHA: job.head_sha || "",
    };
    for (const [k, v] of Object.entries(inputs)) {
      if (typeof v === "string") env[`INPUT_${k.toUpperCase()}`] = v;
    }
    const jobEnv = { ...env, ...(jobDef.env || {}) };

    for (const step of jobDef.steps) {
      const stepName = step.name || step.run?.split("\n")[0] || step.uses || "step";
      await log(`::group::${stepName}`);
      if (step.if && step.if.trim() === "false") { await log("(skipped: if condition false)"); await log("::endgroup::"); continue; }
      if (step.uses) {
        const uses = step.uses.split("@")[0];
        const withIn = step.with || {};
        if (uses === "actions/checkout") {
          await log("[runner] actions/checkout: repository already checked out by the runner");
        } else if (uses === "actions/setup-node") {
          const { stdout } = await execFileAsync("node", ["--version"]).catch(() => ({ stdout: "unknown\n" }));
          await log(`[runner] actions/setup-node: using system node ${stdout.trim()} (requested: ${withIn["node-version"] || "any"}; only the installed system node is available)`);
          if (withIn["node-version"]) await log(`[runner] note: requested node-version ${withIn["node-version"]} is not installed; continuing with system node`);
        } else if (uses === "actions/setup-python") {
          const want = (withIn["python-version"] || "").trim();
          let py = "python3";
          if (want) {
            const m = want.match(/^(\d+)\.(\d+)/);
            if (m) {
              const cand = `python${m[1]}.${m[2]}`;
              const ok = await execFileAsync(cand, ["--version"]).then(() => true).catch(() => false);
              if (ok) py = cand;
              else await log(`[runner] note: requested python-version ${want} (${cand}) is not installed; continuing with system python3`);
            }
          }
          const ver = await execFileAsync(py, ["--version"]).then((r) => r.stdout.trim()).catch(() => "");
          if (!ver) {
            await log(`[runner] actions/setup-python: no python interpreter found on this runner`);
            conclusion = "failure";
            await log("::endgroup::");
            break;
          }
          await log(`[runner] actions/setup-python: using ${py} ${ver} (requested: ${want || "any"})`);
        } else if (uses === "actions/cache") {
          const key = interp(withIn["key"] || "", inputs, varEnv, secretEnv, workDir).trim();
          const pathsSpec = interp(withIn["path"] || "", inputs, varEnv, secretEnv, workDir);
          if (!key) {
            await log("[runner] actions/cache: `key` is required");
            conclusion = "failure";
            await log("::endgroup::");
            break;
          }
          if (!pathsSpec.trim()) {
            await log("[runner] actions/cache: `path` is required");
            conclusion = "failure";
            await log("::endgroup::");
            break;
          }
          const entries = readCacheManifest();
          const exact = entries.find((e) => e.key === key);
          let restored = false;
          if (exact && fs.existsSync(exact.file)) {
            await execFileAsync("tar", ["-xzf", exact.file, "-C", workDir]).then(() => { restored = true; }).catch(() => undefined);
            if (restored) await log(`[runner] actions/cache: cache hit — restored ${humanBytes(exact.size)} from key "${key}"`);
          }
          if (!restored) {
            const restoreKeys = (withIn["restore-keys"] || "").split("\n").map((s) => interp(s, inputs, varEnv, secretEnv, workDir).trim()).filter(Boolean);
            for (const rk of restoreKeys) {
              const cand = entries
                .filter((e) => e.key.startsWith(rk) && fs.existsSync(e.file))
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
              if (!cand) continue;
              const ok = await execFileAsync("tar", ["-xzf", cand.file, "-C", workDir]).then(() => true).catch(() => false);
              if (ok) {
                await log(`[runner] actions/cache: restored from restore-key "${rk}" (key "${cand.key}", ${humanBytes(cand.size)})`);
                restored = true;
                break;
              }
            }
            if (!restored) await log(`[runner] actions/cache: cache miss for key "${key}" — will save at job end`);
            pendingCacheSaves.push({ key, paths: pathsSpec });
          }
        } else if (uses === "actions/upload-artifact") {
          const name = (withIn["name"] || "artifact").trim() || "artifact";
          const pathSpec = interp(withIn["path"] || "", inputs, varEnv, secretEnv, workDir);
          if (!pathSpec.trim()) {
            await log("[runner] actions/upload-artifact: `path` is required");
            conclusion = "failure";
            await log("::endgroup::");
            break;
          }
          const files = resolveArtifactPaths(workDir, pathSpec);
          if (!files.length) {
            const mode = (withIn["if-no-files-found"] || "warn").trim().toLowerCase();
            if (mode === "error") {
              await log(`[runner] actions/upload-artifact: no files matched path "${pathSpec}"`);
              conclusion = "failure";
              await log("::endgroup::");
              break;
            }
            await log(`[runner] actions/upload-artifact: warning — no files matched path "${pathSpec}", nothing uploaded`);
          } else {
            const dest = path.join(config.actionsArtifactsDir, job.run_id, name);
            await fs.promises.rm(dest, { recursive: true, force: true });
            await fs.promises.mkdir(dest, { recursive: true });
            let bytes = 0;
            const manifestFiles: Array<{ path: string; size: number }> = [];
            for (const f of files) {
              const src = path.join(workDir, f);
              const dst = path.join(dest, f);
              await fs.promises.mkdir(path.dirname(dst), { recursive: true });
              await fs.promises.copyFile(src, dst);
              const size = (await fs.promises.stat(src)).size;
              bytes += size;
              manifestFiles.push({ path: f, size });
            }
            await fs.promises.writeFile(
              path.join(dest, "manifest.json"),
              JSON.stringify({ name, run_id: job.run_id, created_at: new Date().toISOString(), files: manifestFiles }, null, 2),
            );
            await log(`[runner] actions/upload-artifact: uploaded ${files.length} file(s) (${humanBytes(bytes)}) as artifact "${name}"`);
          }
        } else if (uses === "actions/download-artifact") {
          const name = (withIn["name"] || "").trim();
          const destRel = (withIn["path"] || ".").trim() || ".";
          const runId = (withIn["run-id"] || "").trim();
          if (runId && runId !== job.run_id) {
            await log(`[runner] actions/download-artifact: only artifacts from the current run are supported (run-id "${runId}" is not this run)`);
            conclusion = "failure";
            await log("::endgroup::");
            break;
          }
          const runDir = path.join(config.actionsArtifactsDir, job.run_id);
          const destBase = path.join(workDir, destRel);
          await fs.promises.mkdir(destBase, { recursive: true });
          if (name) {
            const src = path.join(runDir, name);
            const manifestPath = path.join(src, "manifest.json");
            if (!fs.existsSync(manifestPath)) {
              await log(`[runner] actions/download-artifact: artifact "${name}" was not uploaded in this run`);
              conclusion = "failure";
              await log("::endgroup::");
              break;
            }
            const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8")) as { files: Array<{ path: string }> };
            let count = 0;
            for (const f of manifest.files || []) {
              const from = path.join(src, f.path);
              const to = path.join(destBase, f.path);
              await fs.promises.mkdir(path.dirname(to), { recursive: true });
              await fs.promises.copyFile(from, to);
              count++;
            }
            await log(`[runner] actions/download-artifact: downloaded artifact "${name}" (${count} file(s)) to "${destRel}"`);
          } else {
            let names: string[] = [];
            try { names = (await fs.promises.readdir(runDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { names = []; }
            if (!names.length) {
              await log("[runner] actions/download-artifact: no artifacts were uploaded in this run");
              conclusion = "failure";
              await log("::endgroup::");
              break;
            }
            let total = 0;
            for (const n of names) {
              const manifestPath = path.join(runDir, n, "manifest.json");
              let files: Array<{ path: string }> = [];
              try { files = (JSON.parse(await fs.promises.readFile(manifestPath, "utf8")) as { files: Array<{ path: string }> }).files || []; } catch { files = []; }
              let c = 0;
              for (const f of files) {
                const from = path.join(runDir, n, f.path);
                const to = path.join(destBase, n, f.path);
                await fs.promises.mkdir(path.dirname(to), { recursive: true });
                await fs.promises.copyFile(from, to);
                c++;
              }
              total += c;
              await log(`[runner] actions/download-artifact: downloaded artifact "${n}" (${c} file(s)) to "${destRel}/${n}"`);
            }
            await log(`[runner] actions/download-artifact: downloaded ${names.length} artifact(s), ${total} file(s) total`);
          }
        } else {
          await log(`[runner] unsupported action: ${step.uses} — built in: actions/checkout, actions/setup-node, actions/setup-python, actions/cache, actions/upload-artifact, actions/download-artifact`);
          conclusion = "failure";
          await log("::endgroup::");
          break;
        }
      } else if (step.run) {
        const runText = interp(step.run, inputs, varEnv, secretEnv, workDir);
        const stepEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(step.env || {})) stepEnv[k] = interp(v, inputs, varEnv, secretEnv, workDir);
        const rc = await new Promise<number>((resolve) => {
          const child = spawn("bash", ["-e", "-c", runText], { cwd: workDir, env: { ...jobEnv, ...stepEnv } });
          child.stdout.on("data", (d) => { void log(mask(String(d).replace(/\n$/, ""), secretValues)); });
          child.stderr.on("data", (d) => { void log(mask(String(d).replace(/\n$/, ""), secretValues)); });
          child.on("close", (code) => resolve(code ?? 1));
          child.on("error", () => resolve(1));
        });
        if (rc !== 0) {
          await log(`[runner] step failed with exit code ${rc}`);
          conclusion = "failure";
          await log("::endgroup::");
          break;
        }
      } else {
        await log("[runner] step has neither run: nor uses: — skipped");
      }
      await log("::endgroup::");
    }
  } catch (err) {
    await log(`[runner] job failed: ${(err as Error).message}`);
    conclusion = "failure";
  } finally {
    // actions/cache: save keys that missed (or only matched a
    // restore-key) — before the work dir is deleted, and even when the
    // job failed. A save failure is logged, never fails the job.
    if (pendingCacheSaves.length) {
      for (const save of pendingCacheSaves) {
        try {
          const files = resolveArtifactPaths(workDir, save.paths);
          if (!files.length) {
            await log(`[runner] actions/cache: save skipped for key "${save.key}" — no files matched path`);
            continue;
          }
          if (files.length > 5000) {
            await log(`[runner] actions/cache: save skipped for key "${save.key}" — too many files (${files.length})`);
            continue;
          }
          await fs.promises.mkdir(config.actionsCacheDir, { recursive: true });
          const file = cacheFileForKey(save.key);
          const tmp = `${file}.tmp-${process.pid}`;
          await execFileAsync("tar", ["-czf", tmp, "-C", workDir, ...files]);
          await fs.promises.rename(tmp, file);
          const size = (await fs.promises.stat(file)).size;
          const entries = readCacheManifest().filter((e) => e.key !== save.key);
          entries.push({ key: save.key, file, size, createdAt: new Date().toISOString() });
          writeCacheManifest(entries);
          await log(`[runner] actions/cache: saved ${files.length} file(s) (${humanBytes(size)}) under key "${save.key}"`);
        } catch (err) {
          await log(`[runner] actions/cache: save failed for key "${save.key}": ${(err as Error).message}`);
        }
      }
    }
    await flush();
    await api(`/api/v1/actions/jobs/${job.id}/complete`, "POST", { conclusion }).catch((e) => {
      console.error("[runner] complete failed:", (e as Error).message);
    });
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    console.log(`[runner] job ${job.id} finished: ${conclusion}`);
  }
}

async function main(): Promise<void> {
  console.log(`[runner] polling ${BASE}/api/v1/actions/jobs/next every ${POLL_MS}ms`);
  for (;;) {
    try {
      const res = (await api("/api/v1/actions/jobs/next", "GET")) as { job: JobPayload | null };
      if (res.job) await runJob(res.job);
      else await new Promise((r) => setTimeout(r, POLL_MS));
    } catch (err) {
      console.error("[runner] poll error:", (err as Error).message);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }
}

main().catch((err) => {
  console.error("[runner] fatal:", err);
  process.exit(1);
});
