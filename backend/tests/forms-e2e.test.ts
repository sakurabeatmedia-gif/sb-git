/**
 * SB Git — tests/forms-e2e.test.ts (Tim SB Git Parity, I-4)
 *
 * Uji end-to-end issue form YAML melawan backend sungguhan (Fastify
 * inject + Postgres lokal + git asli). Repo throwaway milik pengujian
 * sendiri (user `formtester`, repo `form-repo` publik) — TIDAK menyentuh
 * repo/data/akun milik orang lain.
 *
 * Dijalankan (dari clone ini):
 *   cd backend
 *   DATABASE_URL=postgres://sbgit_forms:<pass>@127.0.0.1:5432/sbgit_forms \
 *   ADMIN_JWT_SECRET=<secret-32+-karakter> \
 *   REPOS_DIR=/tmp/.../repos RELEASES_DIR=/tmp/.../releases \
 *   npx tsx tests/forms-e2e.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * Yang diuji:
 *   1. Repo dengan .github/ISSUE_TEMPLATE/bug.yml → GET /templates
 *      mengembalikan is_form=true + struktur form lengkap (5 field,
 *      title/labels/assignees top-level).
 *   2. Body issue dirakit dari jawaban (assembleIssueBody, format
 *      GitHub) → POST /issues → issue tercipta dengan isi terformat +
 *      label + assignee dari form.
 *   3. Template .md tetap seperti dulu (body terisi, bukan form).
 *   4. Form dengan tipe tak dikenal → form_errors terisi, field valid
 *      tetap diurai (UI bisa menampilkan peringatan).
 */
import { buildApp } from "../src/index";
import { runMigrations } from "../src/migrate";
import { closeDb } from "../src/db";
import { assembleIssueBody, type IssueForm } from "../src/issue-form-parse";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const USER = "formtester";
const EMAIL = "formtester@example.local";
const PASS = "form-test-pass-123";
const REPO = "form-repo";

const BUG_YML = `name: Bug report
description: Laporkan bug lewat form
title: "[Bug] "
labels: [bug, needs-triage]
assignees:
  - ${USER}
body:
  - type: markdown
    attributes:
      value: |
        Terima kasih sudah melapor.
        Isi form ini selengkapnya.
  - type: textarea
    id: repro
    attributes:
      label: Langkah reproduksi
      description: Langkah demi langkah
    validations:
      required: true
  - type: dropdown
    attributes:
      label: Versi
      options:
        - 1.0
        - 2.0
      multiple: true
  - type: checkboxes
    attributes:
      label: Checklist
      options:
        - label: Saya sudah cek
        - label: Saya pakai versi terbaru
  - type: input
    attributes:
      label: Sistem operasi
`;

const BAD_YML = `name: Rusak
description: Form dengan tipe tak dikenal
body:
  - type: radio
    attributes:
      label: Pilih satu
  - type: input
    attributes:
      label: Nama
`;

const BUG_MD = `---
name: Bug biasa
about: Template markdown lama
title: "[Bug] "
labels: bug
---

**Describe the bug**
Langkah reproduksi...
`;

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log("SKIP: DATABASE_URL tidak diset — uji E2E butuh Postgres lokal");
    process.exit(0);
  }
  await runMigrations();
  const app = buildApp();
  await app.ready();

  const rest = async (method: string, url: string, token?: string, payload?: unknown) => {
    const res = await app.inject({
      method: method as "GET" | "POST" | "PATCH" | "DELETE",
      url,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: payload ? JSON.stringify(payload) : undefined,
    });
    let body: unknown = null;
    try { body = JSON.parse(res.body); } catch { /* bukan JSON */ }
    return { status: res.statusCode, body };
  };

  // --- setup: signup + repo + README + label ---
  const signup = await rest("POST", "/api/v1/auth/signup", undefined, { username: USER, email: EMAIL, password: PASS });
  check("setup: signup 200/201", signup.status === 200 || signup.status === 201, `status=${signup.status} body=${JSON.stringify(signup.body).slice(0, 200)}`);
  const token = (signup.body as { token?: string }).token || "";
  check("setup: token didapat", !!token);
  if (!token) { await app.close(); await closeDb(); process.exit(1); }

  const repo = await rest("POST", "/api/v1/repos", token, { name: REPO, visibility: "public", description: "repo tes form" });
  check("setup: repo dibuat", repo.status === 201, `status=${repo.status}`);
  const readme = await rest("POST", `/api/v1/repos/${USER}/${REPO}/git/files`, token,
    { path: "README.md", content: "# Form repo\n", message: "Add README", mode: "create" });
  check("setup: README.md di-commit", readme.status === 201, `status=${readme.status}`);
  const label = await rest("POST", `/api/v1/repos/${USER}/${REPO}/labels`, token, { name: "bug", color: "ff0000" });
  check("setup: label bug dibuat", label.status === 201 || label.status === 200, `status=${label.status}`);

  const bugYml = await rest("POST", `/api/v1/repos/${USER}/${REPO}/git/files`, token,
    { path: ".github/ISSUE_TEMPLATE/bug.yml", content: BUG_YML, message: "Add bug form", mode: "create" });
  check("setup: bug.yml di-commit", bugYml.status === 201, `status=${bugYml.status} body=${JSON.stringify(bugYml.body).slice(0, 200)}`);
  const bugMd = await rest("POST", `/api/v1/repos/${USER}/${REPO}/git/files`, token,
    { path: ".github/ISSUE_TEMPLATE/bug.md", content: BUG_MD, message: "Add bug md", mode: "create" });
  check("setup: bug.md di-commit", bugMd.status === 201, `status=${bugMd.status}`);
  const badYml = await rest("POST", `/api/v1/repos/${USER}/${REPO}/git/files`, token,
    { path: ".github/ISSUE_TEMPLATE/bad.yml", content: BAD_YML, message: "Add bad form", mode: "create" });
  check("setup: bad.yml di-commit", badYml.status === 201, `status=${badYml.status}`);

  // 1 — GET /templates: form YAML terurai lengkap.
  const tpl = await rest("GET", `/api/v1/repos/${USER}/${REPO}/templates?kind=issue`, token);
  const templates = (tpl.body as { templates?: Record<string, unknown>[] }).templates || [];
  check("templates: 3 template ditemukan", templates.length === 3, JSON.stringify(templates.map((t) => t.path)));
  const formTpl = templates.find((t) => t.path === ".github/ISSUE_TEMPLATE/bug.yml") as Record<string, unknown> | undefined;
  check("templates: bug.yml is_form=true", formTpl?.is_form === true);
  check("templates: bug.yml body kosong (form dirender dari `form`)", formTpl?.body === "");
  check("templates: bug.yml title/labels/assignees top-level",
    formTpl?.title === "[Bug] " &&
    JSON.stringify(formTpl?.labels) === JSON.stringify(["bug", "needs-triage"]) &&
    JSON.stringify(formTpl?.assignees) === JSON.stringify([USER]),
    JSON.stringify(formTpl).slice(0, 400));
  const form = formTpl?.form as IssueForm | undefined;
  check("templates: form punya 5 field", form?.fields?.length === 5, JSON.stringify(form?.fields?.map((f) => f.type)));
  check("templates: field textarea required + id repro",
    form?.fields?.[1]?.type === "textarea" && form?.fields?.[1]?.id === "repro" && form?.fields?.[1]?.required === true);
  check("templates: dropdown multiple + options",
    form?.fields?.[2]?.type === "dropdown" && form?.fields?.[2]?.multiple === true &&
    JSON.stringify(form?.fields?.[2]?.options) === JSON.stringify(["1.0", "2.0"]));
  check("templates: markdown value dari block scalar",
    form?.fields?.[0]?.type === "markdown" && (form?.fields?.[0]?.value || "").includes("Terima kasih"));

  // 2 — Rakit body dari jawaban → buat issue → verifikasi isi + label + assignee.
  const body = assembleIssueBody(form!, {
    repro: "1. Buka app\n2. Crash",
    versi: ["1.0", "2.0"],
    checklist: ["Saya sudah cek"],
    "sistem-operasi": "Linux",
  });
  check("rakit: body format GitHub", body.includes("### Langkah reproduksi\n\n1. Buka app\n2. Crash") && body.includes("- [x] Saya sudah cek"));
  const created = await rest("POST", `/api/v1/repos/${USER}/${REPO}/issues`, token,
    { title: "[Bug] Crash saat buka", body, labels: form?.labels, assignee: form?.assignees?.[0] });
  const issue = (created.body as { issue?: Record<string, unknown> }).issue;
  check("issue dari form: dibuat (number 1)", (created.status === 201 || created.status === 200) && issue?.number === 1, `status=${created.status} body=${JSON.stringify(created.body).slice(0, 300)}`);
  const got = await rest("GET", `/api/v1/repos/${USER}/${REPO}/issues/1`, token);
  const gotIssue = (got.body as { issue?: Record<string, unknown> }).issue;
  check("issue dari form: body terformat tersimpan",
    typeof gotIssue?.body === "string" && (gotIssue.body as string).includes("### Versi\n\n1.0, 2.0") &&
    (gotIssue.body as string).includes("- [ ] Saya pakai versi terbaru"),
    JSON.stringify(got.body).slice(0, 500));
  check("issue dari form: label bug menempel",
    ((gotIssue?.labels as { name: string }[]) || []).some((l) => l.name === "bug"),
    JSON.stringify(gotIssue?.labels));
  check("issue dari form: assignee dari form menempel", gotIssue?.assignee === USER, JSON.stringify(gotIssue?.assignee));

  // 3 — Template .md tetap seperti dulu.
  const mdTpl = templates.find((t) => t.path === ".github/ISSUE_TEMPLATE/bug.md") as Record<string, unknown> | undefined;
  check("templates: bug.md bukan form + body terisi",
    mdTpl?.is_form === false && typeof mdTpl?.body === "string" && (mdTpl.body as string).includes("Describe the bug"));

  // 4 — Form rusak: error dilaporkan, field valid tetap ada.
  const badTpl = templates.find((t) => t.path === ".github/ISSUE_TEMPLATE/bad.yml") as Record<string, unknown> | undefined;
  check("templates: bad.yml is_form + form_errors terisi",
    badTpl?.is_form === true && ((badTpl?.form_errors as string[]) || []).length > 0 &&
    (badTpl?.form_errors as string[]).some((e) => e.includes("radio")),
    JSON.stringify(badTpl).slice(0, 300));
  check("templates: bad.yml field input tetap diurai",
    ((badTpl?.form as IssueForm | undefined)?.fields?.length) === 1 &&
    (badTpl?.form as IssueForm).fields[0].label === "Nama");

  await app.close();
  await closeDb();
}

main().then(() => {
  if (failures) {
    console.log(`${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("ALL PASS");
}).catch((err) => {
  console.error("ERROR:", (err as Error).stack || (err as Error).message);
  process.exit(1);
});
