/**
 * SB Git — Actions runner (collab agent; diperluas Tim SB Git Parity).
 * Usage: RUNNER_TOKEN=<token> npm run runner
 * Polls GET /api/v1/actions/jobs/next, checks out the run's ref into a
 * work dir, runs steps, streams logs, completes the job.
 * Supported steps: `run:` (shell via bash) and `uses:` for the built-in
 * actions below, plus local composite actions and reusable workflows
 * (`jobs.<id>.uses:` — workflow_call). Any other `uses:` fails the step
 * with a clear message — the GitHub Actions catalogue is NOT claimed,
 * and third-party actions are never downloaded or executed (see
 * docs/actions-advanced.md).
 * Built-ins (ronde 6 + parity):
 *  - actions/checkout — repository already checked out by the runner.
 *  - actions/setup-node — system node, version logged honestly.
 *  - actions/setup-python — system python3 (or pythonX.Y when that
 *    binary exists); requested version logged honestly.
 *  - actions/setup-java — locally installed JDK only (JAVA_HOME or
 *    `java` on PATH); fails clearly when no JDK exists — SB Git never
 *    downloads a toolchain.
 *  - actions/setup-go — locally installed Go only; same honest rule.
 *  - actions/github-script — JS in a node:vm sandbox with
 *    github.context + core only; github.rest/graphQL are NOT
 *    supported (the runner has no user token).
 *  - actions/cache — real local cache: tarballs keyed by `key` under
 *    ACTIONS_CACHE_DIR, restored on exact key or `restore-keys`
 *    prefix, saved at job end when there was no exact hit.
 *  - actions/upload-artifact — files copied to the artifact store
 *    (ACTIONS_ARTIFACTS_DIR/<run>/<name>/); listed + downloadable
 *    from the run page.
 *  - actions/download-artifact — same-run artifacts only (a different
 *    run-id fails with a clear message); single artifact lands
 *    directly in `path`, all artifacts land in `path/<name>/`.
 *  - ./.github/actions/<name> — local composite actions
 *    (runs.using: composite only; node/docker actions are rejected).
 *  - ./.github/workflows/<name>.yml (job-level uses) — reusable
 *    workflows, local or from another repo on this same server.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { loadEnv, config, decryptSecret } from "./collab-shared";
import { parseWorkflow, type Workflow, type WorkflowJob, type WorkflowStep } from "./workflow-parse";
import { resolveArtifactPaths, hashFilesInDir, detectJava, detectGo } from "./actions-runner-util";
import { loadLocalAction, localActionName, COMPOSITE_MAX_DEPTH } from "./actions-composite";
import { runGithubScript } from "./actions-script";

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

const BUILTIN_ACTIONS = [
  "actions/checkout", "actions/setup-node", "actions/setup-python",
  "actions/setup-java", "actions/setup-go", "actions/cache",
  "actions/upload-artifact", "actions/download-artifact",
  "actions/github-script",
];

/**
 * What an unknown `uses:` gets instead of a silent failure or a
 * crash: the honest list of what this runner can do, and why the
 * requested action is not among them. Third-party actions are never
 * downloaded or executed — SB Git never runs code fetched from the
 * internet without review (see docs/actions-advanced.md).
 */
function unsupportedActionMessage(): string {
  return (
    `SB Git runs these built-ins: ${BUILTIN_ACTIONS.join(", ")}; plus local composite actions (./.github/actions/<name>). ` +
    `Third-party actions from github.com are NOT downloaded or executed — use a local composite action or a run: step instead (see docs/actions-advanced.md).`
  );
}

/** Reusable-workflow (`workflow_call`) nesting limit. */
const WORKFLOW_CALL_MAX_DEPTH = 5;

// ------------------------------------------------------------------ //
// Step execution context. One job = one top-level ctx; reusable      //
// workflows and composite actions get a child ctx with their own     //
// inputs/secrets (secrets: only what the caller passed and the       //
// callee declared; composite actions get NO secrets at all, GitHub   //
// parity). The log function and the cache-save list are shared.      //
// ------------------------------------------------------------------ //

interface StepCtx {
  inputs: Record<string, unknown>;
  vars: Record<string, string>;
  secrets: Record<string, string>;
  secretValues: string[];
  workDir: string;
  repo: string;
  ref: string;
  event: string;
  runId: string;
  headSha: string;
  workflowName: string;
  jobName: string;
  log: (text: string) => Promise<void>;
  pendingCacheSaves: Array<{ key: string; paths: string }>;
  /** Env accumulated by the job itself (e.g. JAVA_HOME from setup-java). */
  jobEnvExtra: Record<string, string>;
  /** Call chain for cycle detection: run:<id>, composite:<uses>, local:/remote: paths. */
  callChain: string[];
  depth: number;
}

/** Process env for a step: process + vars + ctx secrets + GITHUB_* +
 * INPUT_* (from ctx inputs) + job extras + the job's own env. */
function envForCtx(ctx: StepCtx, extraEnv: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    ...ctx.vars, ...ctx.secrets,
    GITHUB_REF: ctx.ref, GITHUB_EVENT_NAME: ctx.event,
    GITHUB_REPOSITORY: ctx.repo, GITHUB_RUN_ID: ctx.runId,
    GITHUB_SHA: ctx.headSha,
    ...ctx.jobEnvExtra,
  };
  for (const [k, v] of Object.entries(ctx.inputs)) {
    if (typeof v === "string") env[`INPUT_${k.toUpperCase()}`] = v;
  }
  return { ...env, ...extraEnv };
}

/** Run steps in order; false on the first failure (job stops). */
async function runSteps(steps: WorkflowStep[], ctx: StepCtx, extraEnv: Record<string, string>): Promise<boolean> {
  for (const step of steps) {
    if (!(await runOneStep(step, ctx, extraEnv))) return false;
  }
  return true;
}

async function runOneStep(step: WorkflowStep, ctx: StepCtx, extraEnv: Record<string, string>): Promise<boolean> {
  const stepName = step.name || step.run?.split("\n")[0] || step.uses || "step";
  await ctx.log(`::group::${stepName}`);
  let ok: boolean;
  if (step.if && step.if.trim() === "false") {
    await ctx.log("(skipped: if condition false)");
    ok = true;
  } else if (step.uses) {
    ok = await runUsesStep(step, ctx, extraEnv);
  } else if (step.run) {
    ok = await runShellStep(step, ctx, extraEnv);
  } else {
    await ctx.log("[runner] step has neither run: nor uses: — skipped");
    ok = true;
  }
  await ctx.log("::endgroup::");
  return ok;
}

async function runShellStep(step: WorkflowStep, ctx: StepCtx, extraEnv: Record<string, string>): Promise<boolean> {
  const runText = interp(step.run!, ctx.inputs, ctx.vars, ctx.secrets, ctx.workDir);
  const stepEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(step.env || {})) stepEnv[k] = interp(v, ctx.inputs, ctx.vars, ctx.secrets, ctx.workDir);
  const rc = await new Promise<number>((resolve) => {
    const child = spawn("bash", ["-e", "-c", runText], { cwd: ctx.workDir, env: { ...envForCtx(ctx, extraEnv), ...stepEnv } });
    child.stdout.on("data", (d) => { void ctx.log(mask(String(d).replace(/\n$/, ""), ctx.secretValues)); });
    child.stderr.on("data", (d) => { void ctx.log(mask(String(d).replace(/\n$/, ""), ctx.secretValues)); });
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
  if (rc !== 0) {
    await ctx.log(`[runner] step failed with exit code ${rc}`);
    return false;
  }
  return true;
}

/** One `uses:` step. Returns false when the step fails the job. */
async function runUsesStep(step: WorkflowStep, ctx: StepCtx, extraEnv: Record<string, string>): Promise<boolean> {
  const { log, workDir } = ctx;
  const uses = step.uses!.split("@")[0];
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
      await log("[runner] actions/setup-python: no python interpreter found on this runner");
      return false;
    }
    await log(`[runner] actions/setup-python: using ${py} ${ver} (requested: ${want || "any"})`);
  } else if (uses === "actions/setup-java") {
    const want = (withIn["java-version"] || "").trim();
    const dist = (withIn["distribution"] || "").trim();
    if (dist && !["temurin", "zulu", "adopt", "microsoft", "corretto"].includes(dist.toLowerCase())) {
      await log(`[runner] note: distribution "${dist}" is not verified on this runner; using the locally installed JDK`);
    }
    const found = await detectJava();
    if (!found) {
      await log("[runner] actions/setup-java: no JDK installed on this runner — SB Git does not download toolchains; install a JDK on the runner host to use setup-java");
      return false;
    }
    if (want) {
      const wantMajor = want.match(/^(\d+)/)?.[1];
      const gotMajor = found.version.match(/^(\d+)/)?.[1];
      if (wantMajor && gotMajor && wantMajor !== gotMajor) {
        await log(`[runner] note: requested java-version ${want} but the installed JDK is ${found.version}; continuing with the installed JDK`);
      }
    }
    if (found.home) {
      ctx.jobEnvExtra.JAVA_HOME = found.home;
      await log(`[runner] actions/setup-java: using JDK ${found.version} at ${found.bin} (JAVA_HOME=${found.home})`);
    } else {
      await log(`[runner] actions/setup-java: using JDK ${found.version} at ${found.bin}`);
    }
  } else if (uses === "actions/setup-go") {
    const want = (withIn["go-version"] || "").trim();
    const found = await detectGo();
    if (!found) {
      await log("[runner] actions/setup-go: no Go toolchain installed on this runner — SB Git does not download toolchains; install Go on the runner host to use setup-go");
      return false;
    }
    if (want) {
      const wantNorm = want.replace(/^go/i, "");
      const gotNorm = found.version.replace(/^go/i, "");
      if (!gotNorm.startsWith(wantNorm)) {
        await log(`[runner] note: requested go-version ${want} but the installed Go is ${found.version}; continuing with the installed Go`);
      }
    }
    await log(`[runner] actions/setup-go: using Go ${found.version} at ${found.bin}`);
  } else if (uses === "actions/github-script") {
    const script = (withIn["script"] || "").trim();
    if (!script) {
      await log("[runner] actions/github-script: `with.script` is required");
      return false;
    }
    try {
      const { logs: scriptLogs } = await runGithubScript(script, {
        eventName: ctx.event, ref: ctx.ref, sha: ctx.headSha,
        repository: ctx.repo, runId: ctx.runId,
        workflow: ctx.workflowName, job: ctx.jobName,
        actor: null, payload: {},
      }, { env: envForCtx(ctx, extraEnv) });
      for (const l of scriptLogs) await log(l);
      await log("[runner] actions/github-script: script completed");
    } catch (err) {
      await log(`[runner] actions/github-script: ${(err as Error).message}`);
      return false;
    }
  } else if (uses === "actions/cache") {
    const key = interp(withIn["key"] || "", ctx.inputs, ctx.vars, ctx.secrets, workDir).trim();
    const pathsSpec = interp(withIn["path"] || "", ctx.inputs, ctx.vars, ctx.secrets, workDir);
    if (!key) {
      await log("[runner] actions/cache: `key` is required");
      return false;
    }
    if (!pathsSpec.trim()) {
      await log("[runner] actions/cache: `path` is required");
      return false;
    }
    const entries = readCacheManifest();
    const exact = entries.find((e) => e.key === key);
    let restored = false;
    if (exact && fs.existsSync(exact.file)) {
      await execFileAsync("tar", ["-xzf", exact.file, "-C", workDir]).then(() => { restored = true; }).catch(() => undefined);
      if (restored) await log(`[runner] actions/cache: cache hit — restored ${humanBytes(exact.size)} from key "${key}"`);
    }
    if (!restored) {
      const restoreKeys = (withIn["restore-keys"] || "").split("\n").map((s) => interp(s, ctx.inputs, ctx.vars, ctx.secrets, workDir).trim()).filter(Boolean);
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
      ctx.pendingCacheSaves.push({ key, paths: pathsSpec });
    }
  } else if (uses === "actions/upload-artifact") {
    const name = (withIn["name"] || "artifact").trim() || "artifact";
    const pathSpec = interp(withIn["path"] || "", ctx.inputs, ctx.vars, ctx.secrets, workDir);
    if (!pathSpec.trim()) {
      await log("[runner] actions/upload-artifact: `path` is required");
      return false;
    }
    const files = resolveArtifactPaths(workDir, pathSpec);
    if (!files.length) {
      const mode = (withIn["if-no-files-found"] || "warn").trim().toLowerCase();
      if (mode === "error") {
        await log(`[runner] actions/upload-artifact: no files matched path "${pathSpec}"`);
        return false;
      }
      await log(`[runner] actions/upload-artifact: warning — no files matched path "${pathSpec}", nothing uploaded`);
    } else {
      const dest = path.join(config.actionsArtifactsDir, ctx.runId, name);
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
        JSON.stringify({ name, run_id: ctx.runId, created_at: new Date().toISOString(), files: manifestFiles }, null, 2),
      );
      await log(`[runner] actions/upload-artifact: uploaded ${files.length} file(s) (${humanBytes(bytes)}) as artifact "${name}"`);
    }
  } else if (uses === "actions/download-artifact") {
    const name = (withIn["name"] || "").trim();
    const destRel = (withIn["path"] || ".").trim() || ".";
    const runId = (withIn["run-id"] || "").trim();
    if (runId && runId !== ctx.runId) {
      await log(`[runner] actions/download-artifact: only artifacts from the current run are supported (run-id "${runId}" is not this run)`);
      return false;
    }
    const runDir = path.join(config.actionsArtifactsDir, ctx.runId);
    const destBase = path.join(workDir, destRel);
    await fs.promises.mkdir(destBase, { recursive: true });
    if (name) {
      const src = path.join(runDir, name);
      const manifestPath = path.join(src, "manifest.json");
      if (!fs.existsSync(manifestPath)) {
        await log(`[runner] actions/download-artifact: artifact "${name}" was not uploaded in this run`);
        return false;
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
        return false;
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
  } else if (localActionName(uses)) {
    // Local composite action: ./.github/actions/<name>/action.yml.
    let action;
    try {
      action = loadLocalAction(workDir, uses);
    } catch (err) {
      await log(`[runner] local action ${uses}: ${(err as Error).message}`);
      return false;
    }
    if (action.runsUsing !== "composite") {
      await log(`[runner] local action ${uses}: only composite actions are supported (runs.using is "${action.runsUsing || "(missing)"}" — node/docker actions are not executed by the SB Git runner; see docs/actions-advanced.md)`);
      return false;
    }
    if (ctx.callChain.includes(`composite:${uses}`) || ctx.depth >= COMPOSITE_MAX_DEPTH) {
      await log(`[runner] local action ${uses}: composite nesting too deep or cyclic (max depth ${COMPOSITE_MAX_DEPTH})`);
      return false;
    }
    const actionInputs: Record<string, unknown> = {};
    for (const [k, def] of Object.entries(action.inputs)) {
      const raw = withIn[k];
      if (raw !== undefined) actionInputs[k] = interp(raw, ctx.inputs, ctx.vars, ctx.secrets, workDir);
      else if (def.default !== undefined) actionInputs[k] = def.default;
      else if (def.required) {
        await log(`[runner] local action ${uses}: required input "${k}" was not provided`);
        return false;
      }
    }
    for (const k of Object.keys(withIn)) {
      if (!(k in action.inputs)) await log(`[runner] note: local action ${uses} has no input named "${k}"; ignoring it`);
    }
    await log(`[runner] local action ${uses}: running ${action.steps.length} composite step(s)`);
    // Composite steps run WITHOUT the caller's secrets (GitHub parity:
    // a composite action cannot read ${{ secrets.* }} — secrets must
    // be passed in as `with:` inputs by the caller).
    const childCtx: StepCtx = {
      ...ctx,
      inputs: actionInputs,
      secrets: {},
      callChain: [...ctx.callChain, `composite:${uses}`],
      depth: ctx.depth + 1,
    };
    if (!(await runSteps(action.steps, childCtx, {}))) return false;
  } else {
    await log(`[runner] unsupported action: ${step.uses} — ${unsupportedActionMessage()}`);
    return false;
  }
  return true;
}

/**
 * A job-level `uses:` — a reusable workflow (`on: workflow_call`).
 * Resolves the called workflow (local `./.github/workflows/x.yml`, or
 * `owner/repo/.github/workflows/x.yml@ref` from another repo on THIS
 * server), validates it declares `workflow_call`, then runs its jobs'
 * steps as part of this run, with the caller's `with:` as inputs and
 * only the secrets the callee declared (or all of them with
 * `secrets: inherit`). The called workflow's jobs run in the same job
 * log, in file order; a nested `uses:` job recurses (depth limit +
 * cycle detection). Cross-server calls (github.com) are refused with
 * a clear message — SB Git never fetches workflow code from the
 * internet.
 */
async function runCalledWorkflow(jobDef: WorkflowJob, ctx: StepCtx, extraEnv: Record<string, string>): Promise<boolean> {
  const { log } = ctx;
  const uses = jobDef.uses!;
  await log(`[runner] workflow_call: resolving ${uses}`);
  let calleeYaml: string;
  let calleeId: string;
  const local = uses.match(/^\.\/(\.github\/workflows\/[A-Za-z0-9._\/-]+\.ya?ml)$/);
  const remote = uses.match(/^([^/\s]+)\/([^/\s]+)\/\.github\/workflows\/([A-Za-z0-9._\/-]+\.ya?ml)(?:@(.+))?$/);
  if (local) {
    const rel = local[1];
    calleeId = `local:${rel}`;
    try {
      calleeYaml = await fs.promises.readFile(path.join(ctx.workDir, rel), "utf8");
    } catch {
      await log(`[runner] workflow_call: called workflow not found in this repo: ${rel}`);
      return false;
    }
  } else if (remote) {
    const [, owner, repo, file, refRaw] = remote;
    calleeId = `remote:${owner}/${repo}/${file}@${refRaw || "HEAD"}`;
    const bareCandidates = [
      path.join(config.reposDir, "orgs", owner, `${repo}.git`),
      path.join(config.reposDir, owner, `${repo}.git`),
    ];
    const bare = bareCandidates.find((p) => fs.existsSync(p));
    if (!bare) {
      await log(`[runner] workflow_call: repo ${owner}/${repo} not found on this server — cross-server workflow calls (e.g. github.com) are not supported`);
      return false;
    }
    let ref = (refRaw || "").trim();
    if (!ref) {
      try {
        const { stdout } = await execFileAsync("git", ["--git-dir", bare, "symbolic-ref", "--short", "HEAD"]);
        ref = stdout.trim() || "main";
      } catch { ref = "main"; }
    }
    try {
      // `file` is only the basename — the regex already consumed
      // `.github/workflows/`; the repo path needs it back.
      const { stdout } = await execFileAsync("git", ["--git-dir", bare, "show", `${ref}:.github/workflows/${file}`]);
      calleeYaml = stdout;
    } catch {
      await log(`[runner] workflow_call: workflow ${file} not found in ${owner}/${repo} at ref ${ref}`);
      return false;
    }
  } else {
    await log(`[runner] workflow_call: unsupported uses format "${uses}" — expected ./.github/workflows/<name>.yml or <owner>/<repo>/.github/workflows/<name>.yml@<ref>`);
    return false;
  }
  if (ctx.callChain.includes(calleeId)) {
    await log(`[runner] workflow_call: cycle detected — ${uses} is already in the call chain`);
    return false;
  }
  if (ctx.depth >= WORKFLOW_CALL_MAX_DEPTH) {
    await log(`[runner] workflow_call: nesting too deep (max ${WORKFLOW_CALL_MAX_DEPTH})`);
    return false;
  }
  let calleeWf: Workflow;
  try {
    calleeWf = parseWorkflow(calleeYaml);
  } catch (err) {
    await log(`[runner] workflow_call: failed to parse ${uses}: ${(err as Error).message}`);
    return false;
  }
  if (!calleeWf.on.includes("workflow_call")) {
    await log(`[runner] workflow_call: called workflow ${uses} does not declare an \`on: workflow_call\` trigger`);
    return false;
  }
  if (!calleeWf.jobs.length) {
    await log(`[runner] workflow_call: called workflow ${uses} has no jobs`);
    return false;
  }
  const callInputs: Record<string, unknown> = {};
  for (const [k, def] of Object.entries(calleeWf.inputs)) {
    const raw = jobDef.with?.[k];
    if (raw !== undefined) callInputs[k] = interp(raw, ctx.inputs, ctx.vars, ctx.secrets, ctx.workDir);
    else if (def.default !== undefined) callInputs[k] = def.default;
    else if (def.required) {
      await log(`[runner] workflow_call: required input "${k}" was not provided by the caller`);
      return false;
    }
  }
  for (const k of Object.keys(jobDef.with || {})) {
    if (!(k in calleeWf.inputs)) await log(`[runner] note: called workflow ${uses} has no input named "${k}"; ignoring it`);
  }
  let callSecrets: Record<string, string> = {};
  if (jobDef.secrets === "inherit") {
    callSecrets = { ...ctx.secrets };
  } else if (jobDef.secrets) {
    for (const [name, expr] of Object.entries(jobDef.secrets)) {
      if (!(name in calleeWf.secrets)) {
        await log(`[runner] note: called workflow ${uses} does not declare secret "${name}"; not passing it`);
        continue;
      }
      callSecrets[name] = interp(expr, ctx.inputs, ctx.vars, ctx.secrets, ctx.workDir);
    }
  }
  for (const [name, def] of Object.entries(calleeWf.secrets)) {
    if (def.required && !callSecrets[name]) {
      await log(`[runner] workflow_call: required secret "${name}" was not provided by the caller`);
      return false;
    }
  }
  const childCtx: StepCtx = {
    ...ctx,
    inputs: callInputs,
    secrets: callSecrets,
    workflowName: calleeWf.name || uses,
    callChain: [...ctx.callChain, calleeId],
    depth: ctx.depth + 1,
  };
  await log(`[runner] workflow_call: running ${calleeWf.jobs.length} job(s) from ${uses}`);
  for (const calleeJob of calleeWf.jobs) {
    await log(`[runner] workflow_call: job "${calleeJob.name || calleeJob.id}"`);
    const jobCtx: StepCtx = { ...childCtx, jobName: calleeJob.name || calleeJob.id };
    if (calleeJob.uses) {
      if (!(await runCalledWorkflow(calleeJob, jobCtx, calleeJob.env || {}))) return false;
    } else if (!(await runSteps(calleeJob.steps, jobCtx, calleeJob.env || {}))) {
      return false;
    }
  }
  return true;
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

    const ctx: StepCtx = {
      inputs: job.inputs || {},
      vars: varEnv,
      secrets: secretEnv,
      secretValues,
      workDir,
      repo: job.repo,
      ref: job.ref,
      event: job.event,
      runId: job.run_id,
      headSha: job.head_sha || "",
      workflowName: wf.name || job.workflow_path,
      jobName: jobDef.name || jobDef.id,
      log,
      pendingCacheSaves,
      jobEnvExtra: {},
      callChain: [`run:${job.run_id}`],
      depth: 0,
    };

    if (jobDef.uses) {
      // Reusable workflow call (A-7): the job IS the call.
      await log(`::group::${jobDef.name || jobDef.id} (workflow_call)`);
      const ok = await runCalledWorkflow(jobDef, ctx, jobDef.env || {});
      await log("::endgroup::");
      if (!ok) conclusion = "failure";
    } else {
      const ok = await runSteps(jobDef.steps, ctx, jobDef.env || {});
      if (!ok) conclusion = "failure";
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
