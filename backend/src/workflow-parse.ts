/**
 * SB Git — minimal YAML subset parser for GitHub Actions workflow files.
 * Only the constructs SB Git's runner understands: top-level `name`,
 * `on` (events + workflow_dispatch inputs), `jobs` (id, runs-on, env,
 * steps with name/run/uses/with/if). Anything else is ignored, never
 * silently treated as something else. Full YAML is intentionally NOT
 * claimed: unsupported constructs fail the run with a clear message.
 */
export interface WorkflowStep {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
  if?: string;
  env?: Record<string, string>;
}

export interface WorkflowJob {
  id: string;
  name?: string;
  runsOn?: string;
  env?: Record<string, string>;
  steps: WorkflowStep[];
}

export interface Workflow {
  name?: string;
  on: string[];
  inputs: Record<string, { description?: string; required?: boolean; default?: string; type?: string }>;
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
  const wf: Workflow = { on: [], inputs: {}, jobs: [] };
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
        i++;
      } else if (val) {
        wf.on = [parseScalar(val)];
        i++;
      } else {
        i++;
        while (i < lines.length && lines[i].indent > 0) {
          const ev = lines[i].text.replace(/:$/, "").trim();
          const evKv = keyVal(lines[i].text);
          if (evKv) wf.on.push(evKv[0]);
          // workflow_dispatch inputs
          if (evKv && evKv[0] === "workflow_dispatch") {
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
      const blockState: { current: { target: "run"; step: WorkflowStep; indent: number } | null } = { current: null };
      while (i < lines.length && lines[i].indent > 0) {
        const l = lines[i];
        if (blockState.current) {
          const bs = blockState.current;
          if (l.indent > bs.indent) {
            bs.step.run = (bs.step.run ? bs.step.run + "\n" : "") + l.raw.trimEnd();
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
          }
          i++;
          continue;
        }
        if (l.indent === 4 && curJob) {
          const jk = keyVal(l.text);
          if (!jk) { i++; continue; }
          if (jk[0] === "runs-on") curJob.runsOn = parseScalar(jk[1]);
          else if (jk[0] === "name") curJob.name = parseScalar(jk[1]);
          else if (jk[0] === "env") { curEnv = {}; curJob.env = curEnv; curWith = null; }
          else if (jk[0] === "steps") { curWith = null; curEnv = null; }
          i++;
          continue;
        }
        if (l.indent === 6 && curJob) {
          if (l.text.startsWith("- ")) {
            curStep = {};
            curJob.steps.push(curStep);
            curWith = null;
            const rest = l.text.slice(2).trim();
            if (rest) {
              const sk = keyVal(rest);
              if (sk) applyStepKey(curStep, sk, l, (bs) => { blockState.current = bs; });
            }
          } else {
            const jk = keyVal(l.text);
            if (jk && jk[0] === "env") { curEnv = {}; curJob.env = curEnv; }
          }
          i++;
          continue;
        }
        if (l.indent >= 8 && curStep) {
          const jk = keyVal(l.text);
          if (jk) {
            if (jk[0] === "with") { curWith = {}; curStep.with = curWith; }
            else if (jk[0] === "env") { curEnv = {}; curStep.env = curEnv; }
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
    setBlock: (b: { target: "run"; step: WorkflowStep; indent: number }) => void,
  ): void {
    const [k, v] = kv;
    if (k === "name") step.name = parseScalar(v);
    else if (k === "uses") step.uses = parseScalar(v);
    else if (k === "if") step.if = parseScalar(v);
    else if (k === "run") {
      if (v === "|" || v === "|-" || v === "|+") {
        step.run = "";
        setBlock({ target: "run", step, indent: line.indent });
      } else if (v.startsWith(">")) {
        step.run = parseScalar(v.replace(/^>\s*/, ""));
      } else step.run = parseScalar(v);
    }
  }
}
