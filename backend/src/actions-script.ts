/**
 * SB Git — `actions/github-script` (Tim SB Git Parity, A-6).
 *
 * Runs the `with.script` JavaScript in a `node:vm` sandbox (built-in
 * Node only, no new dependency): no `require`, no `process`, no
 * `fetch`, no `eval`/`Function` (code generation disabled), 30s
 * timeout. What the script gets:
 *  - `github.context` — eventName, ref, sha, repository, runId,
 *    workflow, job, actor (null: the runner has no user identity),
 *    payload ({} — the runner payload carries no issue/PR object).
 *  - `core` — info/warning/error (log lines), setFailed (fails the
 *    step), setOutput (recorded + logged; there is no cross-step
 *    outputs plumbing in this runner, so outputs are visible in the
 *    log only), getInput (reads the step's `INPUT_*` env vars).
 *  - `github.rest` / `github.graphql` — NOT implemented: the runner
 *    authenticates with the runner token, not a user token, so it
 *    cannot call the SB Git REST API as a user. Any access throws a
 *    clear error saying so. Scripts that need REST calls should use a
 *    `run:` step with curl + a PAT stored as a secret.
 *
 * The script is wrapped in an async IIFE so top-level `await` works
 * (like the real action). A script that never settles is failed by
 * the wall-clock timeout.
 */
import * as vm from "vm";

export interface GithubScriptContext {
  eventName: string;
  ref: string;
  sha: string;
  repository: string;
  runId: string;
  workflow: string;
  job: string;
  actor: string | null;
  payload: Record<string, unknown>;
}

export interface GithubScriptResult {
  outputs: Record<string, string>;
  logs: string[];
}

export async function runGithubScript(
  script: string,
  context: GithubScriptContext,
  opts?: { timeoutMs?: number; env?: Record<string, string> },
): Promise<GithubScriptResult> {
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const outputs: Record<string, string> = {};
  const logs: string[] = [];
  const restError = (): never => {
    throw new Error(
      "github.rest is not supported by the SB Git runner: the runner has no user token, so it cannot call the SB Git REST API. " +
        "Use a `run:` step with curl and a PAT stored as a secret instead (see docs/actions-advanced.md).",
    );
  };
  const restProxy: unknown = new Proxy(
    {},
    {
      get: restError,
      apply: restError,
    },
  );
  const core = {
    info: (msg: unknown) => { logs.push(String(msg)); },
    warning: (msg: unknown) => { logs.push(`::warning::${msg}`); },
    error: (msg: unknown) => { logs.push(`::error::${msg}`); },
    setFailed: (msg: unknown) => { throw new Error(String(msg)); },
    setOutput: (name: string, value: unknown) => {
      outputs[name] = String(value);
      logs.push(`[github-script] output ${name}=${value}`);
    },
    getInput: (name: string): string => (opts?.env || {})[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] || "",
  };
  const sandbox: Record<string, unknown> = {
    console: {
      log: (...args: unknown[]) => { logs.push(args.map(String).join(" ")); },
      info: (...args: unknown[]) => { logs.push(args.map(String).join(" ")); },
      warn: (...args: unknown[]) => { logs.push(`::warning::${args.map(String).join(" ")}`); },
      error: (...args: unknown[]) => { logs.push(`::error::${args.map(String).join(" ")}`); },
    },
    github: { context, rest: restProxy, graphql: restProxy },
    core,
  };
  const ctx = vm.createContext(sandbox, { name: "github-script" });
  // Wrap in an async IIFE so top-level await works. The vm timeout
  // only bounds synchronous execution; the wall-clock race below
  // bounds an async script that never settles.
  const wrapped = `(async () => {\n${script}\n})()`;
  let result: Promise<unknown>;
  try {
    // codeGeneration is supported by Node 20+ at runtime; the
    // @types/node bundled here does not declare it, hence the cast.
    result = vm.runInContext(wrapped, ctx, {
      timeout: timeoutMs,
      codeGeneration: { strings: false, wasm: false },
    } as vm.RunningCodeOptions) as Promise<unknown>;
  } catch (err) {
    throw new Error(`github-script failed: ${(err as Error).message}`);
  }
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(`github-script timed out after ${timeoutMs}ms`)), timeoutMs).unref();
  });
  try {
    await Promise.race([result, timeout]);
  } catch (err) {
    throw new Error(`github-script failed: ${(err as Error).message}`);
  }
  return { outputs, logs };
}
