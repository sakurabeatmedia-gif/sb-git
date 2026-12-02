/**
 * SB Git — tests/actions-parity.test.ts (Tim SB Git Parity)
 *
 * Celah Actions A-4/A-5/A-6/A-7:
 *   1. Cron: validasi + pencocokan menit (UTC) + slot key.
 *   2. parseWorkflow: `on: schedule` (cron list, cron tidak valid ->
 *      scheduleErrors, filter branches), `on: workflow_call`
 *      (inputs + secrets), job-level `uses:`/`with:`/`secrets:`
 *      (inherit + map) / `needs:`, dan block scalar `with.script: |`.
 *   3. workflowMatchesEvent: event baru release/issues/create/
 *      schedule (types filter, branches filter schedule vs default
 *      branch, tanpa konsep branch untuk release/issues/create).
 *   4. parseCompositeAction + localActionName: action.yml composite
 *      (inputs, steps, run block scalar), penolakan traversal.
 *   5. runGithubScript: context + core (setOutput/setFailed/getInput),
 *      github.rest ditolak dengan pesan jelas, tanpa require/process,
 *      timeout untuk loop tak berujung.
 *   6. Toolchain: parseJavaVersion/parseGoVersion/resolveJavaHome,
 *      detectJava/detectGo dengan bin palsu (tanpa JDK/Go asli).
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<32+ karakter> \
 *   npx tsx tests/actions-parity.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres dan TANPA git server: murni fungsi parse/match +
 * direktori sementara. Impor actions-trigger menarik collab-shared
 * (butuh ADMIN_JWT_SECRET di env, seperti tes lain) tapi tidak
 * membuka koneksi DB apa pun.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { validateCron, cronMatches, scheduleSlot } from "../src/actions-cron";
import { parseWorkflow, type Workflow } from "../src/workflow-parse";
import { workflowMatchesEvent } from "../src/actions-trigger";
import { parseCompositeAction, localActionName } from "../src/actions-composite";
import { runGithubScript } from "../src/actions-script";
import {
  parseJavaVersion, parseGoVersion, resolveJavaHome,
  findExecutable, detectJava, detectGo,
} from "../src/actions-runner-util";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function wfWith(on: string[], onEvents: Workflow["onEvents"]): Workflow {
  return { on, onEvents, inputs: {}, secrets: {}, schedules: [], scheduleErrors: [], jobs: [{ id: "build", steps: [{ run: "echo hi" }] }] };
}

// ---- 1. validateCron ----
for (const good of ["* * * * *", "0 0 * * 0", "*/15 2 * * 1-5", "0 12 1 JAN *", "30 4 1,15 * *", "0 0 * * 7", "5 4 * * sun", "0 0 29 2 *"]) {
  check(`cron valid: ${good}`, validateCron(good) === null, validateCron(good) || undefined);
}
const badCrons: Array<[string, string]> = [
  ["", "empty"],
  ["* * * *", "4 fields"],
  ["* * * * * *", "6 fields"],
  ["61 * * * *", "minute 61"],
  ["* 24 * * *", "hour 24"],
  ["* * 32 * *", "dom 32"],
  ["* * 0 * *", "dom 0"],
  ["* * * 13 *", "month 13"],
  ["* * * * 8", "dow 8"],
  ["*/0 * * * *", "step 0"],
  ["abc * * * *", "garbage"],
  ["5-1 * * * *", "reversed range"],
  ["* * * FOO *", "bad month name"],
];
for (const [expr, why] of badCrons) {
  const err = validateCron(expr);
  check(`cron tidak valid ditolak: ${why} (${JSON.stringify(expr)})`, err !== null && err.length > 10, err || "accepted!");
}

// ---- 2. cronMatches (UTC) ----
const thu = new Date(Date.UTC(2026, 11, 3, 12, 0, 0)); // Kamis 2026-12-03 12:00 UTC
const sun = new Date(Date.UTC(2026, 11, 6, 0, 0, 0)); // Minggu 2026-12-06 00:00 UTC
check("cron cocok menit tepat", cronMatches("0 12 * * *", thu));
check("cron tolak menit lain", !cronMatches("1 12 * * *", thu));
check("cron */15 cocok :00/:15", cronMatches("*/15 * * * *", thu) && cronMatches("*/15 * * * *", new Date(Date.UTC(2026, 11, 3, 12, 15))));
check("cron */15 tolak :07", !cronMatches("*/15 * * * *", new Date(Date.UTC(2026, 11, 3, 12, 7))));
check("cron dow nama thu cocok", cronMatches("0 12 * * thu", thu));
check("cron dow 7 = Minggu", cronMatches("0 0 * * 7", sun) && !cronMatches("0 0 * * 7", thu));
check("cron dow 0 = Minggu", cronMatches("0 0 * * 0", sun));
check("cron bulan JAN cocok", cronMatches("0 12 3 DEC *", thu));
check("cron dom/dow OR: cocok via dom", cronMatches("0 0 15 * 1", new Date(Date.UTC(2026, 11, 15, 0, 0))));
check("cron dom/dow OR: cocok via dow", cronMatches("0 0 15 * 1", new Date(Date.UTC(2026, 11, 7, 0, 0))));
check("cron dom/dow OR: tolak bila dua-duanya tidak cocok", !cronMatches("0 0 15 * 1", new Date(Date.UTC(2026, 11, 8, 0, 0))));
check("cron tidak valid tidak pernah cocok", !cronMatches("99 * * * *", thu));
check("scheduleSlot format UTC", scheduleSlot(thu) === "2026-12-03T12:00Z", scheduleSlot(thu));

// ---- 3. parseWorkflow: on: schedule ----
const ymlSched = `
name: Nightly
on:
  schedule:
    - cron: '*/5 * * * *'
    - cron: '0 0 * * *'
    branches: [main]
  push:
    branches: [main]
jobs:
  nightly:
    runs-on: ubuntu-latest
    steps:
      - run: echo nightly
`;
const wfSched = parseWorkflow(ymlSched);
check("schedule: events ter-parse", wfSched.on.includes("schedule") && wfSched.on.includes("push"), JSON.stringify(wfSched.on));
check("schedule: dua cron ter-parse", JSON.stringify(wfSched.schedules) === JSON.stringify(["*/5 * * * *", "0 0 * * *"]), JSON.stringify(wfSched.schedules));
check("schedule: tanpa error", wfSched.scheduleErrors.length === 0, JSON.stringify(wfSched.scheduleErrors));
check("schedule: branches filter ter-parse", JSON.stringify(wfSched.onEvents.schedule?.branches) === JSON.stringify(["main"]), JSON.stringify(wfSched.onEvents.schedule));

const ymlBadCron = `
name: Bad
on:
  schedule:
    - cron: '99 * * * *'
    - cron: '0 0 * * *'
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`;
const wfBad = parseWorkflow(ymlBadCron);
check("schedule: cron tidak valid TIDAK dijadwalkan", wfBad.schedules.length === 1 && wfBad.schedules[0] === "0 0 * * *", JSON.stringify(wfBad.schedules));
check("schedule: cron tidak valid dicatat dengan alasan", wfBad.scheduleErrors.length === 1 && wfBad.scheduleErrors[0].includes("99"), JSON.stringify(wfBad.scheduleErrors));

// ---- 4. parseWorkflow: on: workflow_call + job-level uses ----
const ymlCall = `
name: Caller
on: push
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
    with:
      who: world
      greeting: 'hi \${{ inputs.name }}'
    secrets: inherit
  call2:
    uses: ./.github/workflows/other.yml
    with:
      who: moon
    secrets:
      TOKEN: \${{ secrets.MY_TOKEN }}
    needs: [call]
jobs2:
  plain:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`;
const wfCall = parseWorkflow(ymlCall);
const callJob = wfCall.jobs.find((j) => j.id === "call");
check("workflow_call: job uses ter-parse", callJob?.uses === "./.github/workflows/reusable.yml", JSON.stringify(callJob));
check("workflow_call: job with ter-parse", callJob?.with?.who === "world" && callJob?.with?.greeting === "hi ${{ inputs.name }}", JSON.stringify(callJob?.with));
check("workflow_call: secrets inherit ter-parse", callJob?.secrets === "inherit", JSON.stringify(callJob?.secrets));
const call2 = wfCall.jobs.find((j) => j.id === "call2");
check("workflow_call: secrets map ter-parse", (call2?.secrets as Record<string, string>)?.TOKEN === "${{ secrets.MY_TOKEN }}", JSON.stringify(call2?.secrets));
check("workflow_call: needs ter-parse", JSON.stringify(call2?.needs) === JSON.stringify(["call"]), JSON.stringify(call2?.needs));

const ymlReusable = `
name: Reusable
on:
  workflow_call:
    inputs:
      who:
        description: Who to greet
        required: true
        default: world
    secrets:
      TOKEN:
        description: API token
        required: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "hello \${{ inputs.who }}"
`;
const wfRe = parseWorkflow(ymlReusable);
check("workflow_call: event ter-parse", wfRe.on.includes("workflow_call"), JSON.stringify(wfRe.on));
check("workflow_call: inputs ter-parse", wfRe.inputs.who?.required === true && wfRe.inputs.who?.default === "world", JSON.stringify(wfRe.inputs));
check("workflow_call: secrets ter-parse", wfRe.secrets.TOKEN?.required === true, JSON.stringify(wfRe.secrets));

// ---- 5. parseWorkflow: with block scalar (github-script) ----
const ymlScript = `
name: Scripted
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/github-script@v7
        with:
          script: |
            core.info('hello from script')
            const x = 1 + 1
            console.log('x=' + x)
`;
const wfScript = parseWorkflow(ymlScript);
const scriptStep = wfScript.jobs[0].steps[0];
check("with block scalar: script multiline ter-parse", (scriptStep.with?.script || "").includes("core.info('hello from script')") && (scriptStep.with?.script || "").includes("const x = 1 + 1"), JSON.stringify(scriptStep.with));

// ---- 6. workflowMatchesEvent: event baru ----
const wRel = wfWith(["release"], { release: { types: ["published"] } });
check("release published cocok", workflowMatchesEvent(wRel, "release", undefined, null, "published"));
check("release created ditolak types", !workflowMatchesEvent(wRel, "release", undefined, null, "created"));
const wRelB = wfWith(["release"], { release: { branches: ["main"] } });
check("release abaikan branches filter (tanpa konsep branch)", workflowMatchesEvent(wRelB, "release", undefined, null, "published"));
const wIss = wfWith(["issues"], { issues: { types: ["opened", "closed", "labeled"] } });
check("issues opened cocok", workflowMatchesEvent(wIss, "issues", undefined, null, "opened"));
check("issues labeled cocok", workflowMatchesEvent(wIss, "issues", undefined, null, "labeled"));
check("issues edited ditolak types", !workflowMatchesEvent(wIss, "issues", undefined, null, "edited"));
const wCreate = wfWith(["create"], { create: {} });
check("create cocok tanpa filter", workflowMatchesEvent(wCreate, "create", undefined, null));
const wSched = wfWith(["schedule"], { schedule: { branches: ["main"] } });
check("schedule cocok default branch main", workflowMatchesEvent(wSched, "schedule", "main", null));
check("schedule tolak bila branches filter tidak cocok", !workflowMatchesEvent(wSched, "schedule", "dev", null));
const wSched2 = wfWith(["schedule"], { schedule: {} });
check("schedule tanpa filter selalu cocok", workflowMatchesEvent(wSched2, "schedule", "main", null));

// ---- 7. parseCompositeAction + localActionName ----
const actionYml = `
name: greet
description: Say hello
inputs:
  who:
    description: Who to greet
    default: world
  loud:
    required: true
runs:
  using: composite
  steps:
    - run: echo "hello \${{ inputs.who }}"
      shell: bash
    - name: loud one
      run: |
        echo "HELLO"
        echo "again"
`;
const act = parseCompositeAction(actionYml);
check("composite: nama + inputs ter-parse", act.name === "greet" && act.inputs.who?.default === "world" && act.inputs.loud?.required === true, JSON.stringify(act.inputs));
check("composite: using ter-parse", act.runsUsing === "composite");
check("composite: steps ter-parse", act.steps.length === 2 && act.steps[0].run === 'echo "hello ${{ inputs.who }}"' && act.steps[0].shell === "bash", JSON.stringify(act.steps));
check("composite: run block scalar ter-parse", (act.steps[1].run || "").includes('echo "HELLO"') && (act.steps[1].run || "").includes('echo "again"'), JSON.stringify(act.steps[1].run));
const actNode = parseCompositeAction("name: x\nruns:\n  using: node20\n  steps:\n    - run: echo hi\n");
check("composite: node20 ter-parse sebagai runsUsing (runner yang menolak)", actNode.runsUsing === "node20");
let threw = false;
try { parseCompositeAction("name: x\ninputs:\n  a:\n    default: b\n"); } catch { threw = true; }
check("composite: tanpa runs: ditolak", threw);
check("localActionName: bentuk ./ diterima", localActionName("./.github/actions/greet") === "greet");
check("localActionName: bentuk tanpa ./ ditolak", localActionName(".github/actions/greet") === null);
check("localActionName: traversal ditolak", localActionName("./.github/actions/../evil") === null);
check("localActionName: action komunitas ditolak", localActionName("actions/checkout@v4") === null);

// ---- 8. runGithubScript (async) ----
async function scriptTests(): Promise<void> {
  const ctx = {
    eventName: "push", ref: "refs/heads/main", sha: "abc123",
    repository: "u/r", runId: "run-1", workflow: "CI", job: "build",
    actor: null, payload: {},
  };
  const r1 = await runGithubScript(
    "core.info('hello ' + github.context.repository);\ncore.setOutput('answer', 42);\nconsole.log('done');",
    ctx,
  );
  check("github-script: context + setOutput + log", r1.outputs.answer === "42" && r1.logs.some((l) => l.includes("hello u/r")) && r1.logs.some((l) => l.includes("done")), JSON.stringify(r1));
  let failed = false;
  try {
    await runGithubScript("core.setFailed('boom');", ctx);
  } catch (e) { failed = (e as Error).message.includes("boom"); }
  check("github-script: setFailed menggagalkan", failed);
  let restErr = "";
  try {
    await runGithubScript("await github.rest.issues.create({});", ctx);
  } catch (e) { restErr = (e as Error).message; }
  check("github-script: github.rest ditolak dengan pesan jelas", restErr.includes("github.rest is not supported"), restErr);
  let procErr = "";
  try {
    await runGithubScript("process.exit(1);", ctx);
  } catch (e) { procErr = (e as Error).message; }
  check("github-script: process tidak tersedia", procErr.includes("process") && procErr.includes("not defined"), procErr);
  let reqErr = "";
  try {
    await runGithubScript("require('fs');", ctx);
  } catch (e) { reqErr = (e as Error).message; }
  check("github-script: require tidak tersedia", reqErr.includes("require") && reqErr.includes("not defined"), reqErr);
  let timeoutErr = "";
  try {
    await runGithubScript("while (true) {}", ctx, { timeoutMs: 200 });
  } catch (e) { timeoutErr = (e as Error).message; }
  check("github-script: loop tak berujung kena timeout", timeoutErr.includes("timed out") || timeoutErr.includes("timeout"), timeoutErr);
  const r2 = await runGithubScript("const x = await Promise.resolve(7); core.setOutput('v', x);", ctx);
  check("github-script: top-level await jalan", r2.outputs.v === "7", JSON.stringify(r2));
}

async function toolchainTests(): Promise<void> {
  check("parseJavaVersion: openjdk", parseJavaVersion('openjdk version "17.0.9" 2023-10-17\nOpenJDK Runtime Environment') === "17.0.9");
  check("parseJavaVersion: tidak ada versi -> null", parseJavaVersion("no java here") === null);
  check("parseGoVersion: go1.21.5", parseGoVersion("go version go1.21.5 linux/amd64") === "go1.21.5");
  check("parseGoVersion: tidak ada -> null", parseGoVersion("nothing") === null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-toolchain-test-"));
  try {
    // Fake JDK: <tmp>/jdk/bin/java mencetak versi ke stderr.
    const jdkBin = path.join(tmp, "jdk", "bin");
    fs.mkdirSync(jdkBin, { recursive: true });
    const fakeJava = path.join(jdkBin, "java");
    fs.writeFileSync(fakeJava, "#!/bin/sh\necho 'openjdk version \"21.0.2\" 2024-01-16' >&2\n");
    fs.chmodSync(fakeJava, 0o755);
    check("resolveJavaHome: <jdk>/bin/java -> <jdk>", resolveJavaHome(fakeJava) === path.join(tmp, "jdk"));
    const foundJava = await detectJava({ javaHome: path.join(tmp, "jdk") });
    check("detectJava: JAVA_HOME palsu terdeteksi", foundJava !== null && foundJava.version === "21.0.2" && foundJava.home === path.join(tmp, "jdk"), JSON.stringify(foundJava));
    // Fake go + java di PATH palsu.
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeGo = path.join(binDir, "go");
    fs.writeFileSync(fakeGo, "#!/bin/sh\necho 'go version go1.22.1 linux/amd64'\n");
    fs.chmodSync(fakeGo, 0o755);
    const fakeJava2 = path.join(binDir, "java");
    fs.writeFileSync(fakeJava2, "#!/bin/sh\necho 'openjdk version \"17.0.9\" 2023-10-17' >&2\n");
    fs.chmodSync(fakeJava2, 0o755);
    check("findExecutable: menemukan bin palsu di extraDirs", findExecutable("go", [binDir]) === fakeGo);
    check("findExecutable: tidak ada -> null", findExecutable("definitely-not-a-tool-xyz", [binDir]) === null);
    const foundGo = await detectGo({ extraDirs: [binDir] });
    check("detectGo: PATH palsu terdeteksi", foundGo !== null && foundGo.version === "go1.22.1", JSON.stringify(foundGo));
    const foundJavaPath = await detectJava({ extraDirs: [binDir] });
    check("detectJava: PATH palsu terdeteksi", foundJavaPath !== null && foundJavaPath.version === "17.0.9", JSON.stringify(foundJavaPath));
    const notFound = await detectJava({ extraDirs: [path.join(tmp, "empty")] });
    check("detectJava: tidak ada -> null", notFound === null);
    const notFoundGo = await detectGo({ extraDirs: [path.join(tmp, "empty")] });
    check("detectGo: tidak ada -> null", notFoundGo === null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

scriptTests()
  .then(() => toolchainTests())
  .then(() => {
    console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.log(`FAIL: harness error: ${(err as Error).message}`);
    process.exit(1);
  });
