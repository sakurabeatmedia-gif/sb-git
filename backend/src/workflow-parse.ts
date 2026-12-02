/**
 * SB Git — minimal YAML subset parser for GitHub Actions workflow files.
 * Only the constructs SB Git's runner understands: top-level `name`,
 * `on` (events + per-event branches/branches-ignore/paths/
 * paths-ignore/types filters + workflow_dispatch inputs), `jobs` (id,
 * runs-on, env, steps with name/run/uses/with/if). Anything else is
 * ignored, never silently treated as something else. Full YAML is
 * intentionally NOT claimed: unsupported constructs fail the run with
 * a clear message.
 */
import { validateCron } from "./actions-cron";

export interface WorkflowStep {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
  if?: string;
  env?: Record<string, string>;
  /** Composite-action steps declare `shell:`; workflow steps ignore it. */
  shell?: string;
}

export interface WorkflowJob {
  id: string;
  name?: string;
  runsOn?: string;
  env?: Record<string, string>;
  /** Reusable-workflow call (A-7): `jobs.<id>.uses:` — a workflow
   * path, not a step action. `with` = caller inputs, `secrets` =
   * caller secrets (`"inherit"` or a name -> expression map). */
  uses?: string;
  with?: Record<string, string>;
  secrets?: Record<string, string> | "inherit";
  needs?: string[];
  steps: WorkflowStep[];
}

export interface WorkflowEventConfig {
  branches?: string[];
  "branches-ignore"?: string[];
  paths?: string[];
  "paths-ignore"?: string[];
  types?: string[];
}

export interface Workflow {
  name?: string;
  on: string[];
  /** Per-event trigger config (branches/paths/types filters). Keys are
   * event names; an event with no config entry means "no filter". */
  onEvents: Record<string, WorkflowEventConfig>;
  inputs: Record<string, { description?: string; required?: boolean; default?: string; type?: string }>;
  /** `on: workflow_call` secret declarations (name -> required flag).
   * Only secrets declared here may be passed to the called workflow. */
  secrets: Record<string, { description?: string; required?: boolean }>;
  /** `on: schedule` cron expressions (validated at parse time). */
  schedules: string[];
  /** Cron expressions under `on: schedule` that failed validation,
   * with the reason each was rejected. The scheduler skips them and
   * the workflow list endpoint surfaces them as `schedule_errors`. */
  scheduleErrors: string[];
  jobs: WorkflowJob[];
}

interface Line { indent: number; text: string; raw: string }

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseScalar(s: string): string {
  let t = s.trim();
  if (t.startsWith("#")) return "";
  // strip trailing comment outside quotes (best effort)
  const hash = t.indexOf(" #");
  if (hash > 0) t = t.slice(0, hash).trim();
  return stripQuotes(t);
}

export function parseWorkflow(yaml: string): Workflow {
  const lines: Line[] = [];
  for (const raw of yaml.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: raw.trim(), raw });
  }
  const wf: Workflow = { on: [], onEvents: {}, inputs: {}, secrets: {}, schedules: [], scheduleErrors: [], jobs: [] };
  const ensureEvent = (name: string): WorkflowEventConfig => {
    if (!wf.onEvents[name]) wf.onEvents[name] = {};
    return wf.onEvents[name];
  };
  /** Record one `cron:` under `on: schedule` — invalid expressions
   * are rejected with a reason instead of silently scheduled. */
  const addCron = (expr: string): void => {
    const bad = validateCron(expr);
    if (bad) wf.scheduleErrors.push(`${expr}: ${bad}`);
    else wf.schedules.push(expr);
  };
  // Parse the subtree under `on: workflow_dispatch:` — `inputs:` at
  // indent 4, input names at indent 6, fields at indent 8. Shared by
  // the map-form `on:` block below.
  const parseDispatchInputs = (): void => {
    i++;
    while (i < lines.length && lines[i].indent > 2) {
      const ikv = keyVal(lines[i].text);
      if (ikv && ikv[0] === "inputs") {
        i++;
        let curInput = "";
        while (i < lines.length && lines[i].indent > 4) {
          const lkv = keyVal(lines[i].text);
          if (!lkv) { i++; continue; }
          if (lines[i].indent === 6) {
            curInput = lkv[0];
            wf.inputs[curInput] = {};
            if (lkv[1]) wf.inputs[curInput].default = parseScalar(lkv[1]);
          } else if (curInput && lines[i].indent > 6) {
            const f = wf.inputs[curInput];
            if (lkv[0] === "description") f.description = parseScalar(lkv[1]);
            if (lkv[0] === "default") f.default = parseScalar(lkv[1]);
            if (lkv[0] === "type") f.type = parseScalar(lkv[1]);
            if (lkv[0] === "required") f.required = lkv[1] === "true";
          }
          i++;
        }
        continue;
      }
      i++;
    }
  };
  // Parse the subtree under `on: workflow_call:` — `inputs:` and
  // `secrets:` at indent 4, entry names at indent 6, fields at
  // indent 8. Same shape as workflow_dispatch inputs above.
  const parseWorkflowCallSubtree = (): void => {
    i++;
    while (i < lines.length && lines[i].indent > 2) {
      const ikv = keyVal(lines[i].text);
      if (ikv && (ikv[0] === "inputs" || ikv[0] === "secrets")) {
        const kind = ikv[0];
        i++;
        let curEntry = "";
        while (i < lines.length && lines[i].indent > 4) {
          const lkv = keyVal(lines[i].text);
          if (!lkv) { i++; continue; }
          if (lines[i].indent === 6) {
            curEntry = lkv[0];
            if (kind === "inputs") {
              wf.inputs[curEntry] = {};
              if (lkv[1]) wf.inputs[curEntry].default = parseScalar(lkv[1]);
            } else {
              wf.secrets[curEntry] = {};
              if (lkv[1]) wf.secrets[curEntry].description = parseScalar(lkv[1]);
            }
          } else if (curEntry && lines[i].indent > 6) {
            const target = kind === "inputs" ? wf.inputs[curEntry] : wf.secrets[curEntry];
            if (!target) { i++; continue; }
            if (lkv[0] === "description") target.description = parseScalar(lkv[1]);
            if (lkv[0] === "default" && kind === "inputs") (target as { default?: string }).default = parseScalar(lkv[1]);
            if (lkv[0] === "type" && kind === "inputs") (target as { type?: string }).type = parseScalar(lkv[1]);
            if (lkv[0] === "required") target.required = lkv[1] === "true";
          }
          i++;
        }
        continue;
      }
      i++;
    }
  };
  let i = 0;
  const keyVal = (text: string): [string, string] | null => {
    const m = text.match(/^([^:#][^:]*):\s*(.*)$/);
    if (!m) return null;
    return [m[1].trim(), m[2].trim()];
  };

  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== 0) { i++; continue; }
    const kv = keyVal(line.text);
    if (!kv) { i++; continue; }
    const [key, val] = kv;
    if (key === "name") { wf.name = parseScalar(val); i++; continue; }
    if (key === "on") {
      if (val.startsWith("[")) {
        wf.on = val.slice(1, val.indexOf("]")).split(",").map((s) => parseScalar(s)).filter(Boolean);
        for (const ev of wf.on) ensureEvent(ev);
        i++;
      } else if (val) {
        wf.on = [parseScalar(val)];
        ensureEvent(wf.on[0]);
        i++;
      } else {
        // Block form. Three shapes (all seen in real workflows):
        //   on:
        //     push:                      <- event, indent 2 (map key)
        //       branches: [main]         <- filter, indent 4 (flow list)
        //       paths:
        //         - src/**                <- filter item, indent 6
        //     pull_request:
        //       types: [opened]
        //   on:
        //     - push                     <- event, indent 2 (list item)
        //     - pull_request
        // Sub-keys other than branches/branches-ignore/paths/
        // paths-ignore/types are ignored (e.g. `tags:`). `schedule:`
        // is parsed separately below (cron list + optional branches
        // filter); `workflow_call:` gets its own subtree parser.
        i++;
        let curEvent: string | null = null;
        let curFilter: keyof WorkflowEventConfig | null = null;
        while (i < lines.length && lines[i].indent > 0) {
          const l = lines[i];
          if (l.indent === 2) {
            curFilter = null;
            if (l.text.startsWith("- ")) {
              const name = parseScalar(l.text.slice(2));
              if (name) {
                curEvent = name;
                wf.on.push(name);
                ensureEvent(name);
              }
              i++;
              continue;
            }
            const evKv = keyVal(l.text);
            if (!evKv) { i++; continue; }
            curEvent = evKv[0];
            wf.on.push(curEvent);
            ensureEvent(curEvent);
            if (curEvent === "workflow_dispatch") {
              parseDispatchInputs();
              curEvent = null;
              continue;
            }
            if (curEvent === "workflow_call") {
              parseWorkflowCallSubtree();
              curEvent = null;
              continue;
            }
            i++;
            continue;
          }
          if (l.indent === 4 && curEvent) {
            // `on: schedule:` — list items `- cron: '...'` (indent 4),
            // an optional `branches:` filter (honoured by the scheduler
            // against the default branch), and nothing else. A `cron:`
            // scalar directly under `schedule:` is accepted leniently.
            if (curEvent === "schedule") {
              if (l.text.startsWith("- ")) {
                const ckv = keyVal(l.text.slice(2));
                if (ckv && ckv[0] === "cron") addCron(parseScalar(ckv[1]));
                curFilter = null;
                i++;
                continue;
              }
              const skv = keyVal(l.text);
              if (skv && skv[0] === "cron") {
                addCron(parseScalar(skv[1]));
                curFilter = null;
                i++;
                continue;
              }
              if (skv && (skv[0] === "branches" || skv[0] === "branches-ignore")) {
                curFilter = skv[0] as keyof WorkflowEventConfig;
                const cfg = ensureEvent(curEvent);
                if (skv[1].startsWith("[")) {
                  cfg[curFilter] = skv[1].slice(1, skv[1].indexOf("]")).split(",").map((s) => parseScalar(s)).filter(Boolean);
                  curFilter = null;
                } else {
                  cfg[curFilter] = cfg[curFilter] || [];
                }
                i++;
                continue;
              }
              curFilter = null;
              i++;
              continue;
            }
            const fk = keyVal(l.text);
            if (!fk) { i++; continue; }
            if (fk[0] === "branches" || fk[0] === "branches-ignore" || fk[0] === "paths" || fk[0] === "paths-ignore" || fk[0] === "types") {
              curFilter = fk[0] as keyof WorkflowEventConfig;
              const cfg = ensureEvent(curEvent);
              if (fk[1].startsWith("[")) {
                cfg[curFilter] = fk[1].slice(1, fk[1].indexOf("]")).split(",").map((s) => parseScalar(s)).filter(Boolean);
                curFilter = null;
              } else {
                cfg[curFilter] = cfg[curFilter] || [];
              }
            } else {
              curFilter = null;
            }
            i++;
            continue;
          }
          if (l.indent === 6 && curEvent && curFilter) {
            if (l.text.startsWith("- ")) {
              const v = parseScalar(l.text.slice(2));
              if (v) (ensureEvent(curEvent)[curFilter] as string[]).push(v);
            }
            i++;
            continue;
          }
          i++;
        }
      }
      continue;
    }
    if (key === "jobs") {
      i++;
      let curJob: WorkflowJob | null = null;
      let curStep: WorkflowStep | null = null;
      let curWith: Record<string, string> | null = null;
      let curEnv: Record<string, string> | null = null;
      // Job-level `with:` / `secrets:` maps (reusable-workflow calls)
      // and a `needs:` list being built.
      let curJobWith: Record<string, string> | null = null;
      let curJobSecrets: Record<string, string> | null = null;
      let curJobNeeds: string[] | null = null;
      // Block scalars: `run: |` and `with.<key>: |` (github-script).
      type BlockCapture =
        | { kind: "run"; step: WorkflowStep; indent: number }
        | { kind: "with"; map: Record<string, string>; key: string; indent: number };
      const blockState: { current: BlockCapture | null } = { current: null };
      const isBlockScalar = (v: string): boolean => v === "|" || v === "|-" || v === "|+";
      while (i < lines.length && lines[i].indent > 0) {
        const l = lines[i];
        if (blockState.current) {
          const bs = blockState.current;
          if (l.indent > bs.indent) {
            const text = l.raw.trimEnd();
            if (bs.kind === "run") bs.step.run = (bs.step.run ? bs.step.run + "\n" : "") + text;
            else bs.map[bs.key] = (bs.map[bs.key] ? bs.map[bs.key] + "\n" : "") + text;
            i++;
            continue;
          }
          blockState.current = null;
        }
        if (l.indent === 2) {
          const jk = keyVal(l.text);
          if (jk) {
            curJob = { id: jk[0], steps: [] };
            wf.jobs.push(curJob);
            curStep = null;
            curJobWith = null;
            curJobSecrets = null;
            curJobNeeds = null;
          }
          i++;
          continue;
        }
        if (l.indent === 4 && curJob) {
          const jk = keyVal(l.text);
          if (!jk) { i++; continue; }
          if (jk[0] === "runs-on") curJob.runsOn = parseScalar(jk[1]);
          else if (jk[0] === "name") curJob.name = parseScalar(jk[1]);
          else if (jk[0] === "uses") { curJob.uses = parseScalar(jk[1]); curJobWith = null; curJobSecrets = null; curJobNeeds = null; }
          else if (jk[0] === "with") { curJobWith = {}; curJob.with = curJobWith; curJobSecrets = null; curJobNeeds = null; }
          else if (jk[0] === "secrets") {
            curJobWith = null;
            curJobNeeds = null;
            if (parseScalar(jk[1]) === "inherit") { curJob.secrets = "inherit"; curJobSecrets = null; }
            else { curJobSecrets = {}; curJob.secrets = curJobSecrets; }
          } else if (jk[0] === "needs") {
            curJobWith = null;
            curJobSecrets = null;
            if (jk[1].startsWith("[")) {
              curJob.needs = jk[1].slice(1, jk[1].indexOf("]")).split(",").map((s) => parseScalar(s)).filter(Boolean);
              curJobNeeds = null;
            } else {
              curJobNeeds = [];
              curJob.needs = curJobNeeds;
            }
          }
          else if (jk[0] === "env") { curEnv = {}; curJob.env = curEnv; curWith = null; curJobWith = null; curJobSecrets = null; curJobNeeds = null; }
          else if (jk[0] === "steps") { curWith = null; curEnv = null; curJobWith = null; curJobSecrets = null; curJobNeeds = null; }
          i++;
          continue;
        }
        if (l.indent === 6 && curJob) {
          if (l.text.startsWith("- ")) {
            if (curJobNeeds) {
              const v = parseScalar(l.text.slice(2));
              if (v) curJobNeeds.push(v);
              i++;
              continue;
            }
            curStep = {};
            curJob.steps.push(curStep);
            curWith = null;
            curJobWith = null;
            curJobSecrets = null;
            const rest = l.text.slice(2).trim();
            if (rest) {
              const sk = keyVal(rest);
              if (sk) applyStepKey(curStep, sk, l, (bs) => { blockState.current = bs; });
            }
          } else {
            const jk = keyVal(l.text);
            if (jk && jk[0] === "env") { curEnv = {}; curJob.env = curEnv; }
            else if (jk && curJobWith) curJobWith[jk[0]] = parseScalar(jk[1]);
            else if (jk && curJobSecrets) curJobSecrets[jk[0]] = parseScalar(jk[1]);
          }
          i++;
          continue;
        }
        if (l.indent >= 8 && curStep) {
          const jk = keyVal(l.text);
          if (jk) {
            if (jk[0] === "with") { curWith = {}; curStep.with = curWith; }
            else if (jk[0] === "env") { curEnv = {}; curStep.env = curEnv; }
            else if (jk[0] === "shell") curStep.shell = parseScalar(jk[1]);
            else if (curWith && l.indent >= 10 && isBlockScalar(jk[1])) {
              // `with:\n  script: |` — multiline value (github-script).
              curWith[jk[0]] = "";
              blockState.current = { kind: "with", map: curWith, key: jk[0], indent: l.indent };
            }
            else if (curWith && l.indent >= 10) curWith[jk[0]] = parseScalar(jk[1]);
            else if (curEnv && l.indent >= 10) curEnv[jk[0]] = parseScalar(jk[1]);
            else applyStepKey(curStep, jk, l, (bs) => { blockState.current = bs; });
          }
          i++;
          continue;
        }
        i++;
      }
      continue;
    }
    i++;
  }
  return wf;

  function applyStepKey(
    step: WorkflowStep,
    kv: [string, string],
    line: Line,
    setBlock: (b: { kind: "run"; step: WorkflowStep; indent: number }) => void,
  ): void {
    const [k, v] = kv;
    if (k === "name") step.name = parseScalar(v);
    else if (k === "uses") step.uses = parseScalar(v);
    else if (k === "if") step.if = parseScalar(v);
    else if (k === "shell") step.shell = parseScalar(v);
    else if (k === "run") {
      if (v === "|" || v === "|-" || v === "|+") {
        step.run = "";
        setBlock({ kind: "run", step, indent: line.indent });
      } else if (v.startsWith(">")) {
        step.run = parseScalar(v.replace(/^>\s*/, ""));
      } else step.run = parseScalar(v);
    }
  }
}
