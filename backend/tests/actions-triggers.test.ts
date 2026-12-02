/**
 * SB Git — tests/actions-triggers.test.ts (Tim SB Git Lanjutan, ronde 6)
 *
 * Pemicu Actions otomatis (A-1) + util runner (A-2):
 *   1. parseWorkflow: blok `on:` dengan filter branches/paths/types
 *      (flow list + block list), bentuk list `on: [push]`, dan inputs
 *      workflow_dispatch tetap ter-parse.
 *   2. globMatch: `*`, `**`, `?` ala filter GitHub.
 *   3. workflowMatchesEvent: pencocokan event + branches (+ignore) +
 *      paths (+ignore) + types; tag push hanya cocok bila tanpa filter
 *      branches.
 *   4. resolveArtifactPaths / hashFilesInDir: glob, direktori, negasi
 *      `!`, dan hash stabil atas isi file.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<32+ karakter> \
 *   npx tsx tests/actions-triggers.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres dan TANPA git server: murni fungsi parse/match +
 * direktori sementara untuk hashFiles. Impor actions-trigger menarik
 * collab-shared (butuh ADMIN_JWT_SECRET di env, seperti tes lain) tapi
 * tidak membuka koneksi DB apa pun.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseWorkflow, type Workflow } from "../src/workflow-parse";
import {
  globMatch,
  workflowMatchesEvent,
} from "../src/actions-trigger";
import {
  resolveArtifactPaths,
  hashFilesInDir,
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
  return { on, onEvents, inputs: {}, jobs: [{ id: "build", steps: [{ run: "echo hi" }] }] };
}

// ---- 1. parseWorkflow: on: filters ----
const yml = `
name: CI
on:
  push:
    branches: [main, release/*]
    paths:
      - src/**
      - package.json
  pull_request:
    branches:
      - main
    types: [opened, synchronize]
  workflow_dispatch:
    inputs:
      name:
        description: Who to greet
        required: true
        default: world
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo hi
`;
const wf = parseWorkflow(yml);
check("on: events ter-parse", wf.on.includes("push") && wf.on.includes("pull_request") && wf.on.includes("workflow_dispatch"), JSON.stringify(wf.on));
check("on: push branches flow list", JSON.stringify(wf.onEvents.push?.branches) === JSON.stringify(["main", "release/*"]), JSON.stringify(wf.onEvents.push));
check("on: push paths block list", JSON.stringify(wf.onEvents.push?.paths) === JSON.stringify(["src/**", "package.json"]), JSON.stringify(wf.onEvents.push));
check("on: pull_request branches block list", JSON.stringify(wf.onEvents.pull_request?.branches) === JSON.stringify(["main"]));
check("on: pull_request types flow list", JSON.stringify(wf.onEvents.pull_request?.types) === JSON.stringify(["opened", "synchronize"]));
check("on: workflow_dispatch inputs tetap ter-parse", wf.inputs.name?.required === true && wf.inputs.name?.default === "world", JSON.stringify(wf.inputs));
check("jobs tetap ter-parse", wf.jobs.length === 1 && wf.jobs[0].steps.length === 2);

const wfList = parseWorkflow("name: X\non: [push, pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
check("on: [push, pull_request] flow list", wfList.on.includes("push") && wfList.on.includes("pull_request"));

const wfScalar = parseWorkflow("name: X\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
check("on: push skalar", wfScalar.on.includes("push") && Object.keys(wfScalar.onEvents).includes("push"));

const wfDash = parseWorkflow("name: X\non:\n  - push\n  - pull_request\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
check("on: bentuk list (- push)", wfDash.on.includes("push") && wfDash.on.includes("pull_request"));

// ---- 2. globMatch ----
check("glob * tidak lintas /", globMatch("release/*", "release/v1") && !globMatch("release/*", "release/v1/x"));
check("glob ** lintas /", globMatch("src/**", "src/a/b/c.ts") && globMatch("src/**", "src/x.ts"));
check("glob **/ cocok di root", globMatch("**/*.md", "README.md") && globMatch("**/*.md", "docs/a.md"));
check("glob ? satu karakter", globMatch("v?.0", "v1.0") && !globMatch("v?.0", "v12.0"));
check("glob tanpa magic harus sama persis", globMatch("main", "main") && !globMatch("main", "main-x"));

// ---- 3. workflowMatchesEvent ----
const wPush = wfWith(["push"], { push: { branches: ["main", "release/*"] } });
check("push cocok branch main", workflowMatchesEvent(wPush, "push", "main", ["a.txt"]));
check("push cocok branch release/*", workflowMatchesEvent(wPush, "push", "release/v2", ["a.txt"]));
check("push tolak branch lain", !workflowMatchesEvent(wPush, "push", "feature/x", ["a.txt"]));
check("push tolak event lain", !workflowMatchesEvent(wPush, "pull_request", "main", ["a.txt"]));

const wPaths = wfWith(["push"], { push: { paths: ["src/**"], "paths-ignore": ["src/generated/**"] } });
check("push cocok paths src/**", workflowMatchesEvent(wPaths, "push", "main", ["src/a.ts", "README.md"]));
check("push tolak bila hanya file di luar paths", !workflowMatchesEvent(wPaths, "push", "main", ["README.md"]));
check("push tolak bila semua file kena paths-ignore", !workflowMatchesEvent(wPaths, "push", "main", ["src/generated/x.ts"]));

const wTypes = wfWith(["pull_request"], { pull_request: { branches: ["main"], types: ["opened", "synchronize"] } });
check("PR opened cocok (base main)", workflowMatchesEvent(wTypes, "pull_request", "main", ["a.ts"], "opened"));
check("PR synchronize cocok", workflowMatchesEvent(wTypes, "pull_request", "main", ["a.ts"], "synchronize"));
check("PR reopened ditolak types", !workflowMatchesEvent(wTypes, "pull_request", "main", ["a.ts"], "reopened"));
check("PR tolak base branch lain", !workflowMatchesEvent(wTypes, "pull_request", "dev", ["a.ts"], "opened"));

const wTag = wfWith(["push"], { push: {} });
check("tag push cocok tanpa filter branches", workflowMatchesEvent(wTag, "push", null, ["a.ts"]));
const wTagF = wfWith(["push"], { push: { branches: ["main"] } });
check("tag push ditolak bila ada filter branches", !workflowMatchesEvent(wTagF, "push", null, ["a.ts"]));

// ---- 4. resolveArtifactPaths / hashFilesInDir ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-artifacts-test-"));
try {
  fs.mkdirSync(path.join(tmp, "src", "deep"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "src", "a.ts"), "aaa");
  fs.writeFileSync(path.join(tmp, "src", "deep", "b.ts"), "bbb");
  fs.writeFileSync(path.join(tmp, "README.md"), "readme");
  fs.writeFileSync(path.join(tmp, "build.log"), "log");

  const all = resolveArtifactPaths(tmp, "src/**\nREADME.md");
  check("resolve glob + file", JSON.stringify(all) === JSON.stringify(["README.md", "src/a.ts", "src/deep/b.ts"]), JSON.stringify(all));
  const dirOnly = resolveArtifactPaths(tmp, "src");
  check("resolve direktori", JSON.stringify(dirOnly) === JSON.stringify(["src/a.ts", "src/deep/b.ts"]));
  const neg = resolveArtifactPaths(tmp, "src/**\n!src/deep/**");
  check("resolve negasi !", JSON.stringify(neg) === JSON.stringify(["src/a.ts"]), JSON.stringify(neg));
  const none = resolveArtifactPaths(tmp, "missing/**");
  check("resolve tanpa cocok = kosong", none.length === 0);

  const h1 = hashFilesInDir(tmp, "src/**");
  const h2 = hashFilesInDir(tmp, "src/**");
  check("hashFiles stabil", h1.length === 64 && h1 === h2);
  fs.writeFileSync(path.join(tmp, "src", "a.ts"), "aaa-changed");
  const h3 = hashFilesInDir(tmp, "src/**");
  check("hashFiles berubah bila isi berubah", h3 !== h1);
  check("hashFiles kosong bila tak cocok", hashFilesInDir(tmp, "nope/**") === "");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
