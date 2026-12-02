/**
 * SB Git — Actions: workflows, runs, secrets, variables, environments,
 * commit check status, and the runner job queue (collab agent).
 * Only built-in steps are executed by the runner (see src/runner.ts);
 * no GitHub Actions catalogue is claimed.
 */
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import type { FastifyInstance, FastifyReply } from "fastify";
import { pool, config } from "../collab-shared";
import {
  badRequest, forbidden, notFound, requireAuth, requireRepoRead,
  requireRepoRole, requireRepoRoleOr404, requireActionsEnabled, actionsPermissions, encryptSecret, maskSecrets, git, refSha,
  repoBarePath, showFile, listTreeFiles, logActivity, dispatchWebhooks,
  ApiError,
} from "../collab-shared";
import { parseWorkflow, type Workflow } from "../workflow-parse";

async function loadWorkflow(repoOwner: string, repoName: string, ref: string, workflowFile: string, isOrg = false): Promise<{ wf: Workflow; content: string }> {
  const bare = repoBarePath(repoOwner, repoName, isOrg);
  const content = await showFile(bare, ref, `.github/workflows/${workflowFile}`);
  if (!content) throw notFound(`workflow not found: ${workflowFile}`);
  let wf: Workflow;
  try {
    wf = parseWorkflow(content);
  } catch (err) {
    throw badRequest(`workflow parse failed: ${(err as Error).message}`);
  }
  if (!wf.jobs.length) throw badRequest("workflow has no jobs");
  return { wf, content };
}

async function createRun(
  repoId: string, repoOwner: string, repoName: string,
  wf: Workflow, workflowFile: string, ref: string, event: string,
  inputs: Record<string, unknown>, createdBy: string | null, headSha: string | null,
  environment?: string,
): Promise<{ id: string }> {
  const { rows } = await pool.query(
    `INSERT INTO action_runs (repo_id, workflow_name, workflow_path, ref, event, inputs, head_sha, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [repoId, wf.name || workflowFile, `.github/workflows/${workflowFile}`, ref, event,
     { ...inputs, ...(environment ? { _environment: environment } : {}) }, headSha, createdBy],
  );
  const runId = rows[0].id;
  for (const job of wf.jobs) {
    await pool.query(
      "INSERT INTO action_jobs (run_id, name) VALUES ($1,$2)",
      [runId, job.name || job.id],
    );
  }
  return { id: runId };
}

async function runJson(runId: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query("SELECT * FROM action_runs WHERE id=$1", [runId]);
  if (!rows.length) throw notFound("run not found");
  const jobs = await pool.query(
    "SELECT id, name, status, conclusion, log_text, started_at, finished_at FROM action_jobs WHERE run_id=$1 ORDER BY created_at",
    [runId],
  );
  return { ...rows[0], jobs: jobs.rows };
}

export function registerActionRoutes(app: FastifyInstance): void {
  // ---- workflows (read from the repo tree) ----
  app.get("/api/v1/repos/:owner/:repo/actions/workflows", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const files = (await listTreeFiles(bare, ref, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f));
    const out: Record<string, unknown>[] = [];
    for (const f of files) {
      const name = f.split("/").pop()!;
      try {
        const { wf } = await loadWorkflow(repo.owner_name, repo.name, ref, name, !!repo.org_id);
        out.push({ name: wf.name || name, path: f, file: name, on: wf.on, schedules: wf.schedules, schedule_errors: wf.scheduleErrors, inputs: wf.inputs, jobs: wf.jobs.map((j) => ({ id: j.id, name: j.name || j.id, runs_on: j.runsOn, uses: j.uses || null, steps: j.steps.length })) });
      } catch {
        out.push({ name, path: f, file: name, parse_error: true });
      }
    }
    return { workflows: out };
  });

  app.get("/api/v1/repos/:owner/:repo/actions/workflows/:name", async (req) => {
    const p = req.params as { owner: string; repo: string; name: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { ref?: string };
    const ref = q.ref || `refs/heads/${repo.default_branch}`;
    const { wf, content } = await loadWorkflow(repo.owner_name, repo.name, ref, p.name, !!repo.org_id);
    return { workflow: { name: wf.name || p.name, path: `.github/workflows/${p.name}`, on: wf.on, schedules: wf.schedules, schedule_errors: wf.scheduleErrors, inputs: wf.inputs, secrets: wf.secrets, jobs: wf.jobs }, content };
  });

  // ---- runs ----
  app.get("/api/v1/repos/:owner/:repo/actions/runs", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const q = req.query as { status?: string; workflow?: string; limit?: string };
    const where = ["repo_id = $1"];
    const args: unknown[] = [repo.id];
    if (q.status) { where.push(`status = $${args.length + 1}`); args.push(q.status); }
    if (q.workflow) { where.push(`workflow_path = $${args.length + 1}`); args.push(`.github/workflows/${q.workflow}`); }
    const { rows } = await pool.query(
      `SELECT * FROM action_runs WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ${Math.min(Number(q.limit) || 30, 100)}`,
      args,
    );
    return { runs: rows };
  });

  app.get("/api/v1/repos/:owner/:repo/actions/runs/:id", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query("SELECT id FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("run not found");
    return { run: await runJson(p.id) };
  });

  // ---- run logs (plain text) ----
  // The runner appends to action_jobs.log_text via POST /actions/jobs/:id/logs;
  // this endpoint serves the stored logs back to the dashboard (Actions.tsx
  // fetches it with apiText and falls back to the run payload when it fails).
  // Read access follows the repo: anyone who can read the repo can read logs.
  app.get("/api/v1/repos/:owner/:repo/actions/runs/:id/logs", async (req, reply: FastifyReply) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const run = await pool.query("SELECT id FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!run.rows.length) throw notFound("run not found");
    const jobs = await pool.query(
      "SELECT name, status, conclusion, log_text FROM action_jobs WHERE run_id=$1 ORDER BY created_at",
      [p.id],
    );
    const parts: string[] = [];
    for (const j of jobs.rows) {
      const conclusion = j.conclusion ? `/${j.conclusion as string}` : "";
      parts.push(`=== ${j.name as string} [${j.status as string}${conclusion}] ===`);
      parts.push((j.log_text as string) || "(no output)");
    }
    const text = parts.length ? parts.join("\n") : "No logs recorded for this run yet.";
    return reply.type("text/plain; charset=utf-8").send(text);
  });

  // ---- run artifacts (uploaded by actions/upload-artifact) ----
  // The runner stores artifacts on disk under
  // <actionsArtifactsDir>/<run_id>/<name>/ with a manifest.json; these
  // endpoints read that store back. Anyone who can read the repo can
  // list/download artifacts, like GitHub.
  app.get("/api/v1/repos/:owner/:repo/actions/runs/:id/artifacts", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const run = await pool.query("SELECT id FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!run.rows.length) throw notFound("run not found");
    const runDir = path.join(config.actionsArtifactsDir, p.id);
    const artifacts: Array<{ name: string; files: Array<{ path: string; size: number }>; size: number; created_at: string | null }> = [];
    try {
      const entries = await fs.promises.readdir(runDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        let manifest: { files?: Array<{ path: string; size: number }>; created_at?: string } | null = null;
        try {
          manifest = JSON.parse(await fs.promises.readFile(path.join(runDir, e.name, "manifest.json"), "utf8"));
        } catch { /* no manifest: list as empty artifact */ }
        const files = manifest?.files || [];
        artifacts.push({ name: e.name, files, size: files.reduce((n, f) => n + (f.size || 0), 0), created_at: manifest?.created_at || null });
      }
    } catch { /* no artifacts stored for this run yet */ }
    return { artifacts };
  });

  app.get("/api/v1/repos/:owner/:repo/actions/runs/:id/artifacts/:name/download", async (req, reply: FastifyReply) => {
    const p = req.params as { owner: string; repo: string; id: string; name: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const run = await pool.query("SELECT id FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!run.rows.length) throw notFound("run not found");
    const dir = path.join(config.actionsArtifactsDir, p.id, p.name);
    try {
      await fs.promises.readFile(path.join(dir, "manifest.json"), "utf8");
    } catch {
      throw notFound("artifact not found");
    }
    const tar = spawn("tar", ["--exclude=manifest.json", "-czf", "-", "-C", dir, "."]);
    reply.header("Content-Disposition", `attachment; filename="${p.name.replace(/["\\]/g, "_")}.tar.gz"`);
    reply.type("application/gzip");
    return reply.send(tar.stdout);
  });

  app.post("/api/v1/repos/:owner/:repo/actions/workflows/:name/dispatch", async (req) => {
    const p = req.params as { owner: string; repo: string; name: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    // M1: a repo whose Actions setting is 'none' must not dispatch.
    await requireActionsEnabled(repo.id);
    const b = (req.body || {}) as { ref?: string; inputs?: Record<string, unknown>; environment?: string };
    const ref = b.ref || repo.default_branch;
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const refFull = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
    if (!(await (async () => { try { await git(["rev-parse", "--verify", "--quiet", refFull], bare); return true; } catch { return false; } })())) {
      throw badRequest(`ref not found: ${ref}`);
    }
    const { wf } = await loadWorkflow(repo.owner_name, repo.name, refFull, p.name);
    if (!wf.on.includes("workflow_dispatch")) throw badRequest("workflow does not declare a workflow_dispatch trigger");
    const inputs = { ...(b.inputs || {}) };
    for (const [k, def] of Object.entries(wf.inputs)) {
      if (def.required && inputs[k] === undefined && def.default === undefined) throw badRequest(`input required: ${k}`);
      if (inputs[k] === undefined && def.default !== undefined) inputs[k] = def.default;
    }
    if (b.environment) {
      const env = await pool.query("SELECT id FROM environments WHERE repo_id=$1 AND name=$2", [repo.id, b.environment]);
      if (!env.rows.length) throw badRequest(`environment not found: ${b.environment}`);
    }
    const headSha = await refSha(bare, refFull);
    const run = await createRun(repo.id, repo.owner_name, repo.name, wf, p.name, ref, "workflow_dispatch", inputs, user.id, headSha, b.environment);
    await logActivity(repo.id, user.id, "action_dispatch", `Workflow ${wf.name || p.name} dispatched`, { run_id: run.id });
    return { run: await runJson(run.id) };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/runs/:id/rerun", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    // M1: re-running is executing again — blocked while permissions=none,
    // even if the run was created before Actions were disabled.
    await requireActionsEnabled(repo.id);
    const b = (req.body || {}) as { failed_only?: boolean };
    const { rows } = await pool.query("SELECT * FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("run not found");
    const run = rows[0];
    if (run.status !== "completed" && run.status !== "cancelled") throw badRequest("only a completed or cancelled run can be re-run");
    const where = b.failed_only ? "AND conclusion IN ('failure','cancelled')" : "";
    await pool.query(
      `UPDATE action_jobs SET status='queued', conclusion=NULL, log_text='', started_at=NULL, finished_at=NULL
        WHERE run_id=$1 ${where}`, [run.id],
    );
    await pool.query("UPDATE action_runs SET status='queued', conclusion=NULL, updated_at=now() WHERE id=$1", [run.id]);
    await logActivity(repo.id, user.id, "action_rerun", `Run ${run.id} re-run${b.failed_only ? " (failed jobs only)" : ""}`, { run_id: run.id });
    return { run: await runJson(run.id) };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/runs/:id/cancel", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT * FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("run not found");
    const run = rows[0];
    if (run.status === "completed") throw badRequest("run already completed");
    await pool.query("UPDATE action_runs SET status='cancelled', conclusion='cancelled', updated_at=now() WHERE id=$1", [run.id]);
    await pool.query("UPDATE action_jobs SET status='cancelled', conclusion='cancelled', finished_at=now() WHERE run_id=$1 AND status != 'completed'", [run.id]);
    await logActivity(repo.id, user.id, "action_cancel", `Run ${run.id} cancelled`, { run_id: run.id });
    return { run: await runJson(run.id) };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/runs/:id/approve", async (req) => {
    const p = req.params as { owner: string; repo: string; id: string };
    const { repo, user } = await requireRepoRole(req, p.owner, p.repo, "Write");
    const { rows } = await pool.query("SELECT * FROM action_runs WHERE id=$1 AND repo_id=$2", [p.id, repo.id]);
    if (!rows.length) throw notFound("run not found");
    const run = rows[0];
    const envName = (run.inputs as Record<string, unknown>)._environment as string | undefined;
    if (!envName) throw badRequest("run has no environment requiring approval");
    const env = await pool.query("SELECT required_reviewers FROM environments WHERE repo_id=$1 AND name=$2", [repo.id, envName]);
    if (!env.rows.length) throw notFound("environment not found");
    const reviewers: string[] = env.rows[0].required_reviewers || [];
    if (reviewers.length && !reviewers.includes(user.id)) throw forbidden("you are not a required reviewer for this environment");
    const approvals = new Set<string>(((run.inputs as Record<string, unknown>)._env_approvals as string[]) || []);
    approvals.add(user.id);
    const inputs = { ...(run.inputs as Record<string, unknown>), _env_approvals: [...approvals] };
    await pool.query("UPDATE action_runs SET inputs=$1, updated_at=now() WHERE id=$2", [inputs, run.id]);
    return { run: await runJson(run.id), approvals: [...approvals] };
  });

  // ---- commit check status ----
  app.get("/api/v1/repos/:owner/:repo/git/commits/:sha/checks", async (req) => {
    const p = req.params as { owner: string; repo: string; sha: string };
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const { rows } = await pool.query(
      `SELECT r.id, r.workflow_name, r.status, r.conclusion, r.event, r.created_at,
              (SELECT count(*)::int FROM action_jobs j WHERE j.run_id=r.id) AS jobs,
              (SELECT count(*)::int FROM action_jobs j WHERE j.run_id=r.id AND j.conclusion='success') AS jobs_success
         FROM action_runs r WHERE r.repo_id=$1 AND r.head_sha=$2 ORDER BY r.created_at DESC`,
      [repo.id, p.sha],
    );
    const overall = rows.length === 0 ? "none"
      : rows.some((r) => r.conclusion === "failure") ? "failure"
      : rows.every((r) => r.status === "completed" && r.conclusion === "success") ? "success"
      : "pending";
    return { sha: p.sha, state: overall, checks: rows };
  });

  // ---- secrets (values never returned) ----
  // RENDAH-1 (ronde 4): requireRepoRoleOr404 — anon (dan siapa pun di
  // bawah Maintain) mendapat 404, bukan 401 yang mengonfirmasi repo
  // itu ada. Level tetap Maintain, sama seperti POST/DELETE di bawah.
  app.get("/api/v1/repos/:owner/:repo/actions/secrets", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Maintain");
    const { rows } = await pool.query(
      "SELECT id, name, created_at, updated_at FROM action_secrets WHERE repo_id=$1 ORDER BY name", [repo.id],
    );
    return { secrets: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/secrets", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const b = (req.body || {}) as { name?: string; value?: string };
    if (!b.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name)) throw badRequest("name must be a valid secret name (letters, digits, underscore)");
    if (typeof b.value !== "string" || !b.value) throw badRequest("value is required");
    await pool.query(
      `INSERT INTO action_secrets (repo_id, name, encrypted_value) VALUES ($1,$2,$3)
       ON CONFLICT (repo_id, name) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value, updated_at=now()`,
      [repo.id, b.name.toUpperCase(), encryptSecret(b.value)],
    );
    return { ok: true, name: b.name.toUpperCase() };
  });

  app.delete("/api/v1/repos/:owner/:repo/actions/secrets/:name", async (req) => {
    const p = req.params as { owner: string; repo: string; name: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const { rowCount } = await pool.query("DELETE FROM action_secrets WHERE repo_id=$1 AND name=$2", [repo.id, p.name.toUpperCase()]);
    if (!rowCount) throw notFound("secret not found");
    return { ok: true };
  });

  // ---- variables (values ARE returned: variables are not secrets) ----
  // RENDAH-1 (ronde 4): sama seperti secrets di atas.
  app.get("/api/v1/repos/:owner/:repo/actions/variables", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Maintain");
    const { rows } = await pool.query("SELECT id, name, value, created_at, updated_at FROM action_variables WHERE repo_id=$1 ORDER BY name", [repo.id]);
    return { variables: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/variables", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const b = (req.body || {}) as { name?: string; value?: string };
    if (!b.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name)) throw badRequest("name must be a valid variable name");
    if (typeof b.value !== "string") throw badRequest("value is required");
    await pool.query(
      `INSERT INTO action_variables (repo_id, name, value) VALUES ($1,$2,$3)
       ON CONFLICT (repo_id, name) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [repo.id, b.name.toUpperCase(), b.value],
    );
    return { ok: true, name: b.name.toUpperCase() };
  });

  app.delete("/api/v1/repos/:owner/:repo/actions/variables/:name", async (req) => {
    const p = req.params as { owner: string; repo: string; name: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const { rowCount } = await pool.query("DELETE FROM action_variables WHERE repo_id=$1 AND name=$2", [repo.id, p.name.toUpperCase()]);
    if (!rowCount) throw notFound("variable not found");
    return { ok: true };
  });

  // ---- environments ----
  // Daftar environment (Maintain, bukan Admin: POST/DELETE environment
  // sudah bergerbang Maintain, dan kolaborator Maintain yang bisa membuat
  // environment harus bisa melihat daftarnya — kalau tidak, ia buta
  // terhadap konfigurasi yang ia kelola sendiri. Anon di repo publik —
  // dan kolaborator di bawah Maintain — tetap mendapat 404 gaya GitHub.
  // required_reviewers + wait_timer_seconds memang data konfigurasi
  // deployment, tapi level baca mengikuti gerbang mutasi, bukan Admin.)
  app.get("/api/v1/repos/:owner/:repo/actions/environments", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRoleOr404(req, p.owner, p.repo, "Maintain");
    const { rows } = await pool.query("SELECT * FROM environments WHERE repo_id=$1 ORDER BY name", [repo.id]);
    return { environments: rows };
  });

  app.post("/api/v1/repos/:owner/:repo/actions/environments", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const b = (req.body || {}) as { name?: string; required_reviewers?: string[]; wait_timer_seconds?: number };
    if (!b.name) throw badRequest("name is required");
    const reviewers: string[] = [];
    for (const name of b.required_reviewers || []) {
      const u = await pool.query("SELECT id FROM users WHERE lower(username)=lower($1)", [name]);
      if (!u.rows.length) throw badRequest(`unknown user: ${name}`);
      reviewers.push(u.rows[0].id);
    }
    const { rows } = await pool.query(
      `INSERT INTO environments (repo_id, name, required_reviewers, wait_timer_seconds) VALUES ($1,$2,$3,$4)
       ON CONFLICT (repo_id, name) DO UPDATE SET required_reviewers=EXCLUDED.required_reviewers, wait_timer_seconds=EXCLUDED.wait_timer_seconds
       RETURNING *`,
      [repo.id, b.name, JSON.stringify(reviewers), Math.max(0, Number(b.wait_timer_seconds) || 0)],
    );
    return { environment: rows[0] };
  });

  app.delete("/api/v1/repos/:owner/:repo/actions/environments/:name", async (req) => {
    const p = req.params as { owner: string; repo: string; name: string };
    const { repo } = await requireRepoRole(req, p.owner, p.repo, "Maintain");
    const { rowCount } = await pool.query("DELETE FROM environments WHERE repo_id=$1 AND name=$2", [repo.id, p.name]);
    if (!rowCount) throw notFound("environment not found");
    return { ok: true };
  });

  // ---- runner queue (token auth, not user JWT) ----
  // Returns false when no runner is configured on this backend: a poll
  // with no token (e.g. a dashboard probe) then gets an honest empty
  // answer instead of a noisy 503. A poll that presents a token while
  // no runner is configured is a misconfiguration (503).
  function runnerConfigured(req: import("fastify").FastifyRequest): boolean {
    const token = req.headers["x-runner-token"];
    if (!config.runnerToken) {
      if (token) throw new ApiError(503, "runner not configured: RUNNER_TOKEN is not set");
      return false;
    }
    if (token !== config.runnerToken) throw forbidden("invalid runner token");
    return true;
  }

  app.get("/api/v1/actions/jobs/next", async (req) => {
    if (!runnerConfigured(req)) return { job: null, runner_configured: false };
    // Oldest queued job whose run is queued/in_progress, environment
    // approvals satisfied and wait timer elapsed.
    const { rows } = await pool.query(
      `SELECT j.id AS job_id, j.name AS job_name, r.id AS run_id, r.repo_id, r.workflow_path,
              r.ref, r.event, r.inputs, r.head_sha, r.created_at AS run_created_at
         FROM action_jobs j JOIN action_runs r ON r.id = j.run_id
        WHERE j.status = 'queued' AND r.status IN ('queued','in_progress')
        ORDER BY r.created_at, j.created_at LIMIT 20`,
    );
    for (const row of rows) {
      // M1 (defence in depth): a run queued before Actions were disabled
      // must never be picked up. It stays queued — if an Admin re-enables
      // Actions the run can proceed; nothing is claimed or executed here.
      if ((await actionsPermissions(row.repo_id)) === "none") continue;
      const inputs = (row.inputs || {}) as Record<string, unknown>;
      const envName = inputs._environment as string | undefined;
      if (envName) {
        const env = await pool.query(
          "SELECT required_reviewers, wait_timer_seconds FROM environments WHERE repo_id=$1 AND name=$2",
          [row.repo_id, envName],
        );
        if (env.rows.length) {
          const wait = Number(env.rows[0].wait_timer_seconds || 0);
          if (Date.now() - new Date(row.run_created_at).getTime() < wait * 1000) continue;
          const reviewers: string[] = env.rows[0].required_reviewers || [];
          const approvals = new Set<string>((inputs._env_approvals as string[]) || []);
          if (reviewers.length && !reviewers.some((r) => approvals.has(r))) continue;
        }
      }
      // Claim it.
      await pool.query("UPDATE action_jobs SET status='in_progress', started_at=now() WHERE id=$1", [row.job_id]);
      await pool.query("UPDATE action_runs SET status='in_progress', updated_at=now() WHERE id=$1", [row.run_id]);
      const repo = await pool.query(
        `SELECT r.id, r.name, COALESCE(u.username, o.slug) AS owner_name
           FROM repos r LEFT JOIN users u ON u.id=r.owner_id LEFT JOIN orgs o ON o.id=r.org_id
          WHERE r.id=$1`, [row.repo_id],
      );
      const secrets = await pool.query("SELECT name, encrypted_value FROM action_secrets WHERE repo_id=$1", [row.repo_id]);
      const variables = await pool.query("SELECT name, value FROM action_variables WHERE repo_id=$1", [row.repo_id]);
      return {
        job: {
          id: row.job_id, name: row.job_name, run_id: row.run_id,
          repo_id: row.repo_id, repo: repo.rows[0] ? `${repo.rows[0].owner_name}/${repo.rows[0].name}` : null,
          workflow_path: row.workflow_path, ref: row.ref, event: row.event,
          inputs: row.inputs, head_sha: row.head_sha,
          secrets: secrets.rows, variables: variables.rows,
        },
      };
    }
    return { job: null };
  });

  app.post("/api/v1/actions/jobs/:id/logs", async (req) => {
    runnerConfigured(req);
    const p = req.params as { id: string };
    const b = (req.body || {}) as { lines?: string[]; text?: string };
    const chunk = Array.isArray(b.lines) ? b.lines.join("\n") : (b.text || "");
    if (!chunk) return { ok: true };
    const { rows } = await pool.query("SELECT run_id, log_text FROM action_jobs WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("job not found");
    // Mask any secret value that leaked into the log: runner already
    // masks, this is defence in depth using the stored (encrypted)
    // values' plaintext — decrypted server-side only for masking.
    let masked = chunk;
    try {
      const secs = await pool.query(
        "SELECT encrypted_value FROM action_secrets WHERE repo_id=(SELECT repo_id FROM action_runs WHERE id=$1)",
        [rows[0].run_id],
      );
      const { decryptSecret } = await import("../collab-shared");
      const values = secs.rows.map((s) => { try { return decryptSecret(s.encrypted_value); } catch { return ""; } }).filter(Boolean);
      masked = maskSecrets(chunk, values);
    } catch { /* masking is best-effort */ }
    await pool.query(
      "UPDATE action_jobs SET log_text = log_text || $2 WHERE id=$1",
      [p.id, (rows[0].log_text ? "\n" : "") + masked],
    );
    return { ok: true };
  });

  app.post("/api/v1/actions/jobs/:id/complete", async (req) => {
    runnerConfigured(req);
    const p = req.params as { id: string };
    const b = (req.body || {}) as { conclusion?: string };
    const conclusion = b.conclusion === "success" ? "success" : b.conclusion === "skipped" ? "skipped" : b.conclusion === "cancelled" ? "cancelled" : "failure";
    const { rows } = await pool.query("SELECT run_id FROM action_jobs WHERE id=$1", [p.id]);
    if (!rows.length) throw notFound("job not found");
    await pool.query(
      "UPDATE action_jobs SET status='completed', conclusion=$2, finished_at=now() WHERE id=$1",
      [p.id, conclusion],
    );
    const runId = rows[0].run_id;
    const jobs = await pool.query("SELECT status, conclusion FROM action_jobs WHERE run_id=$1", [runId]);
    if (jobs.rows.every((j) => j.status === "completed" || j.status === "cancelled")) {
      const runConclusion = jobs.rows.some((j) => j.conclusion === "failure") ? "failure"
        : jobs.rows.some((j) => j.conclusion === "cancelled") ? "cancelled" : "success";
      await pool.query("UPDATE action_runs SET status='completed', conclusion=$1, updated_at=now() WHERE id=$2", [runConclusion, runId]);
      const run = await pool.query("SELECT repo_id, workflow_name, head_sha FROM action_runs WHERE id=$1", [runId]);
      if (run.rows.length) {
        await dispatchWebhooks(run.rows[0].repo_id, "workflow_run", { action: "completed", conclusion: runConclusion, workflow: run.rows[0].workflow_name, head_sha: run.rows[0].head_sha });
      }
    }
    return { ok: true, conclusion };
  });
}

export { createRun };
