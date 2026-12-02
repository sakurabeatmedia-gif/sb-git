/**
 * SB Git — local composite actions (Tim SB Git Parity, A-6).
 *
 * A composite action is a `.github/actions/<name>/action.yml` in the
 * SAME repo as the workflow that uses it:
 *
 *   name: greet
 *   inputs:
 *     who:
 *       description: Who to greet
 *       default: world
 *   runs:
 *     using: composite
 *     steps:
 *       - run: echo "hello ${{ inputs.who }}"
 *         shell: bash
 *
 * Only `runs.using: composite` is executed. `node20`/`node12`/`docker`
 * actions are NOT executed: a node action would run arbitrary
 * third-party (or even first-party) JavaScript downloaded from the
 * internet, and a docker action needs a Docker daemon on the runner —
 * both are out of scope for this self-hosted runner. The runner fails
 * those steps with a clear message instead of pretending to run them.
 *
 * Composite steps run in the caller's job with the caller's variables
 * but WITHOUT the caller's secrets (GitHub parity: a composite action
 * cannot read `${{ secrets.* }}` — secrets must be passed in as
 * `with:` inputs by the caller). Nested composite calls are allowed
 * up to COMPOSITE_MAX_DEPTH; cycles fail with a clear message.
 */
import * as fs from "fs";
import * as path from "path";
import type { WorkflowStep } from "./workflow-parse";

export const COMPOSITE_MAX_DEPTH = 3;

export interface CompositeInputDef {
  description?: string;
  required?: boolean;
  default?: string;
}

export interface CompositeAction {
  name?: string;
  description?: string;
  inputs: Record<string, CompositeInputDef>;
  /** Must be exactly "composite" to run; anything else is rejected. */
  runsUsing: string;
  steps: WorkflowStep[];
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
  const hash = t.indexOf(" #");
  if (hash > 0) t = t.slice(0, hash).trim();
  return stripQuotes(t);
}

/**
 * Minimal YAML-subset parser for action.yml. Only the constructs a
 * composite action needs: top-level `name`/`description`, `inputs:`
 * (name -> description/required/default), `runs:` (`using:` + `steps:`
 * with name/run/uses/with/if/env/shell). Anything else is ignored.
 * Throws on a structurally unusable file (no `runs:` block).
 */
export function parseCompositeAction(yaml: string): CompositeAction {
  const lines: Line[] = [];
  for (const raw of yaml.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: raw.trim(), raw });
  }
  const keyVal = (text: string): [string, string] | null => {
    const m = text.match(/^([^:#][^:]*):\s*(.*)$/);
    if (!m) return null;
    return [m[1].trim(), m[2].trim()];
  };
  const action: CompositeAction = { inputs: {}, runsUsing: "", steps: [] };
  let i = 0;
  // Block scalar capture for `run: |` inside a composite step. A
  // holder object (not a bare `let`) so the closure applyStepKey can
  // set it without TS narrowing the variable to `never`.
  const blockState: { current: { step: WorkflowStep; indent: number } | null } = { current: null };
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== 0) { i++; continue; }
    const kv = keyVal(line.text);
    if (!kv) { i++; continue; }
    const [key, val] = kv;
    if (key === "name") { action.name = parseScalar(val); i++; continue; }
    if (key === "description") { action.description = parseScalar(val); i++; continue; }
    if (key === "inputs") {
      i++;
      let cur = "";
      while (i < lines.length && lines[i].indent > 0) {
        const lkv = keyVal(lines[i].text);
        if (!lkv) { i++; continue; }
        if (lines[i].indent === 2) {
          cur = lkv[0];
          action.inputs[cur] = {};
          if (lkv[1]) action.inputs[cur].default = parseScalar(lkv[1]);
        } else if (cur && lines[i].indent > 2) {
          const f = action.inputs[cur];
          if (lkv[0] === "description") f.description = parseScalar(lkv[1]);
          if (lkv[0] === "default") f.default = parseScalar(lkv[1]);
          if (lkv[0] === "required") f.required = lkv[1] === "true";
        }
        i++;
      }
      continue;
    }
    if (key === "runs") {
      i++;
      let curStep: WorkflowStep | null = null;
      let curWith: Record<string, string> | null = null;
      let curEnv: Record<string, string> | null = null;
      while (i < lines.length && lines[i].indent > 0) {
        const l = lines[i];
        if (blockState.current) {
          const b = blockState.current;
          if (l.indent > b.indent) {
            b.step.run = (b.step.run ? b.step.run + "\n" : "") + l.raw.trimEnd();
            i++;
            continue;
          }
          blockState.current = null;
        }
        if (l.indent === 2) {
          const rkv = keyVal(l.text);
          if (rkv && rkv[0] === "using") action.runsUsing = parseScalar(rkv[1]);
          // `steps:` itself carries no value; its items are indent 4.
          i++;
          continue;
        }
        if (l.indent === 4 && l.text.startsWith("- ")) {
          curStep = {};
          action.steps.push(curStep);
          curWith = null;
          curEnv = null;
          const rest = l.text.slice(2).trim();
          if (rest) {
            const sk = keyVal(rest);
            if (sk) applyStepKey(curStep, sk, l);
          }
          i++;
          continue;
        }
        if (l.indent >= 6 && curStep) {
          const skv = keyVal(l.text);
          if (skv) {
            if (skv[0] === "with") { curWith = {}; curStep.with = curWith; }
            else if (skv[0] === "env") { curEnv = {}; curStep.env = curEnv; }
            else if (curWith && l.indent >= 8) curWith[skv[0]] = parseScalar(skv[1]);
            else if (curEnv && l.indent >= 8) curEnv[skv[0]] = parseScalar(skv[1]);
            else applyStepKey(curStep, skv, l);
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
  if (!action.runsUsing && !action.steps.length) {
    throw new Error("action.yml has no `runs:` block");
  }
  return action;

  function applyStepKey(step: WorkflowStep, kv: [string, string], line: Line): void {
    const [k, v] = kv;
    if (k === "name") step.name = parseScalar(v);
    else if (k === "uses") step.uses = parseScalar(v);
    else if (k === "if") step.if = parseScalar(v);
    else if (k === "shell") step.shell = parseScalar(v);
    else if (k === "run") {
      if (v === "|" || v === "|-" || v === "|+") {
        step.run = "";
        blockState.current = { step, indent: line.indent };
      } else if (v.startsWith(">")) step.run = parseScalar(v.replace(/^>\s*/, ""));
      else step.run = parseScalar(v);
    }
  }
}

/**
 * Is this `uses:` a local composite action reference?
 * Accepted: `./.github/actions/<name>` (GitHub's form). Returns the
 * action name, or null. Rejects traversal (`..`) and nested paths
 * with a slash beyond the action dir.
 */
export function localActionName(uses: string): string | null {
  const base = uses.split("@")[0];
  const m = base.match(/^\.?\/\.github\/actions\/([A-Za-z0-9._-]+)$/);
  if (!m) return null;
  return m[1];
}

/** Read + parse a local composite action from a checked-out work dir. */
export function loadLocalAction(workDir: string, uses: string): CompositeAction {
  const name = localActionName(uses);
  if (!name) throw new Error(`not a local action reference: ${uses}`);
  const dir = path.join(workDir, ".github", "actions", name);
  const file = path.join(dir, "action.yml");
  if (!fs.existsSync(file)) {
    const yamlFile = path.join(dir, "action.yaml");
    if (!fs.existsSync(yamlFile)) throw new Error(`local action not found: .github/actions/${name}/action.yml (no action.yml in this repo)`);
    return parseCompositeAction(fs.readFileSync(yamlFile, "utf8"));
  }
  return parseCompositeAction(fs.readFileSync(file, "utf8"));
}
