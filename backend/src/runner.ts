/**
 * SB Git — Actions runner (collab agent).
 * Usage: RUNNER_TOKEN=<token> npm run runner
 * Polls GET /api/v1/actions/jobs/next, checks out the run's ref into a
 * work dir, runs steps, streams logs, completes the job.
 * Supported steps: `run:` (shell via bash) and `uses:` limited to the
 * built-ins `actions/checkout` (already checked out) and
 * `actions/setup-node` (system node, version logged honestly).
 * Any other `uses:` fails the step with a clear message — the GitHub
 * Actions catalogue is NOT claimed.
 */
import * as fs from "fs";
import * as path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { loadEnv, config, decryptSecret } from "./collab-shared";
import { parseWorkflow } from "./workflow-parse";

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

/** Interpolate ${{ inputs.x }}, ${{ vars.X }} and ${{ secrets.X }} in a
 * step's run:/env text. Plain $VAR expansion is left to bash. */
function interp(
  text: string,
  inputs: Record<string, unknown>,
  vars: Record<string, string>,
  secrets: Record<string, string>,
): string {
  return text
    .replace(/\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/g, (_m, k) => String(inputs[k] ?? ""))
    .replace(/\$\{\{\s*vars\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => vars[k] ?? "")
    .replace(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => secrets[k] ?? "");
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
        if (uses === "actions/checkout") {
          await log("[runner] actions/checkout: repository already checked out by the runner");
        } else if (uses === "actions/setup-node") {
          const { stdout } = await execFileAsync("node", ["--version"]).catch(() => ({ stdout: "unknown\n" }));
          await log(`[runner] actions/setup-node: using system node ${stdout.trim()} (requested: ${step.with?.["node-version"] || "any"}; only the installed system node is available)`);
          const withEnv = step.with || {};
          if (withEnv["node-version"]) await log(`[runner] note: requested node-version ${withEnv["node-version"]} is not installed; continuing with system node`);
        } else {
          await log(`[runner] unsupported action: ${step.uses} — only actions/checkout and actions/setup-node are built in`);
          conclusion = "failure";
          await log("::endgroup::");
          break;
        }
      } else if (step.run) {
        const runText = interp(step.run, inputs, varEnv, secretEnv);
        const stepEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(step.env || {})) stepEnv[k] = interp(v, inputs, varEnv, secretEnv);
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
