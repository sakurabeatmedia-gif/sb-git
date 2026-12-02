/**
 * SB Git — tests/templates.test.ts (Tim SB Git Lanjutan, ronde 6, P2-A / D-2)
 *
 * Parser template issue/PR di backend/src/routes/templates.ts: front
 * matter YAML (name/about/title/labels/assignees), form YAML (.yml),
 * dan config.yml (blank_issues_enabled). Fungsi-fungsi ini murni —
 * tidak menyentuh DB/git — jadi bisa diuji tanpa Postgres.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<redacted>
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * CATATAN ENV: impor templates.ts menarik collab-shared, yang menuntut
 * ADMIN_JWT_SECRET ≥32 karakter saat import (bukan secret sungguhan —
 * nilai dummy di atas cukup karena tes ini tidak menyentuh JWT/DB).
 */
import {
  isTemplateConfigFile,
  parseBlankIssuesAllowed,
  parseMarkdownTemplate,
  parseTemplateFrontMatter,
  parseYamlFormTemplate,
} from "../src/routes/templates";
import {
  assembleIssueBody,
  parseIssueFormYaml,
  validateIssueFormAnswers,
} from "../src/issue-form-parse";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// 1. Front matter lengkap: field terurai, body bersih tanpa `---`.
const bug = `---
name: Bug report
about: Laporkan bug
title: "[Bug] "
labels: bug, needs-triage
assignees: octocat
---

**Describe the bug**
Langkah reproduksi...
`;
const parsed = parseTemplateFrontMatter(bug);
check("front matter: name", parsed.fields.name === "Bug report");
check("front matter: about", parsed.fields.about === "Laporkan bug");
check("front matter: title", parsed.fields.title === "[Bug] ");
check("front matter: labels string", eq(parsed.fields.labels, "bug, needs-triage"));
check("front matter: assignees", parsed.fields.assignees === "octocat");
check("front matter: body tanpa ---", parsed.body.startsWith("**Describe the bug**"));
check("front matter: body tidak berisi ---", !parsed.body.includes("---"));

// 2. Labels gaya list YAML `- item` dan gaya `[a, b]`.
const listLabels = parseTemplateFrontMatter(`---
name: X
labels:
  - bug
  - help wanted
---
Body
`);
check("labels list YAML", eq(listLabels.fields.labels, ["bug", "help wanted"]));
const bracketLabels = parseMarkdownTemplate(`---
name: X
labels: [bug, "help wanted"]
---
Body
`, ".github/ISSUE_TEMPLATE/x.md");
check("labels [a, b]", eq(bracketLabels.labels, ["bug", "help wanted"]));

// 3. Tanpa front matter: body utuh, field kosong.
const plain = parseTemplateFrontMatter("# Judul\n\nIsi biasa.\n");
check("tanpa front matter: field kosong", eq(plain.fields, {}));
check("tanpa front matter: body utuh", plain.body === "# Judul\n\nIsi biasa.\n");

// 4. Front matter tanpa penutup: diperlakukan sebagai isi biasa.
const unclosed = parseTemplateFrontMatter("---\nname: X\n\nBody tanpa penutup.\n");
check("front matter tak tertutup: field kosong", eq(unclosed.fields, {}));
check("front matter tak tertutup: body utuh", unclosed.body.startsWith("---\n"));

// 5. parseMarkdownTemplate: nama fallback = nama file, label terurai.
const t1 = parseMarkdownTemplate(bug, ".github/ISSUE_TEMPLATE/bug.md");
check("template: name dari front matter", t1.name === "Bug report");
check("template: labels terurai", eq(t1.labels, ["bug", "needs-triage"]));
check("template: assignees terurai", eq(t1.assignees, ["octocat"]));
check("template: title dari front matter", t1.title === "[Bug] ");
check("template: path dipertahankan", t1.path === ".github/ISSUE_TEMPLATE/bug.md");
check("template: bukan form", t1.is_form === false);
const t2 = parseMarkdownTemplate("Isi tanpa front matter.\n", ".github/PULL_REQUEST_TEMPLATE.md");
check("template: nama fallback dari file", t2.name === "PULL_REQUEST_TEMPLATE");
check("template: body utuh tanpa front matter", t2.body === "Isi tanpa front matter.\n");
check("template: labels kosong", eq(t2.labels, []));

// 6. Form YAML: name + description dibaca, body kosong, is_form=true.
const form = parseYamlFormTemplate(
  "name: Bug report\n" +
  "description: Laporkan bug lewat form\n" +
  "body:\n  - type: textarea\n",
  ".github/ISSUE_TEMPLATE/bug.yml",
);
check("form YAML: name", form.name === "Bug report");
check("form YAML: about dari description", form.about === "Laporkan bug lewat form");
check("form YAML: body kosong", form.body === "");
check("form YAML: is_form", form.is_form === true);
const formNoName = parseYamlFormTemplate("description: Tanpa nama\n", ".github/ISSUE_TEMPLATE/x.yaml");
check("form YAML: nama fallback dari file", formNoName.name === "x");

// 7. config.yml: blank_issues_enabled.
check("config: null → blank diizinkan", parseBlankIssuesAllowed(null) === true);
check("config: tanpa kunci → blank diizinkan", parseBlankIssuesAllowed("contact_links:\n  - name: X\n") === true);
check("config: false → blank dilarang", parseBlankIssuesAllowed("blank_issues_enabled: false\n") === false);
check("config: true → blank diizinkan", parseBlankIssuesAllowed("blank_issues_enabled: true\n") === true);

// 8. config.yml/config.yaml BUKAN template — tidak boleh bocor ke daftar.
//    (P2-A fix: config.yml sempat muncul sebagai kartu "config" di pemilih
//    template New issue karena addFile memperlakukan semua .yml sebagai form.)
check("config file: .github/ISSUE_TEMPLATE/config.yml", isTemplateConfigFile(".github/ISSUE_TEMPLATE/config.yml") === true);
check("config file: config.yaml", isTemplateConfigFile(".github/ISSUE_TEMPLATE/config.yaml") === true);
check("config file: docs/.github juga dikecualikan", isTemplateConfigFile("docs/.github/ISSUE_TEMPLATE/config.yml") === true);
check("config file: huruf besar tetap dikecualikan", isTemplateConfigFile(".github/ISSUE_TEMPLATE/CONFIG.YML") === true);
check("config file: bug.md bukan config", isTemplateConfigFile(".github/ISSUE_TEMPLATE/bug.md") === false);
check("config file: feature.yml bukan config", isTemplateConfigFile(".github/ISSUE_TEMPLATE/feature.yml") === false);
check("config file: config-template.yml bukan config", isTemplateConfigFile(".github/ISSUE_TEMPLATE/config-template.yml") === false);
check("config file: myconfig.yml bukan config", isTemplateConfigFile(".github/ISSUE_TEMPLATE/myconfig.yml") === false);

// 9. Issue form YAML (I-4): semua tipe field GitHub diurai + dirakit.
const formYml = `name: Bug report
description: Laporkan bug lewat form
title: "[Bug] "
labels: [bug, needs-triage]
assignees:
  - octocat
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
      placeholder: Tulis langkahnya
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
          required: true
  - type: input
    attributes:
      label: Sistem operasi
`;
const { form: fullForm, errors: fullErrors } = parseIssueFormYaml(formYml);
check("form: tanpa error parse", fullErrors.length === 0, JSON.stringify(fullErrors));
check("form: name", fullForm?.name === "Bug report");
check("form: description", fullForm?.description === "Laporkan bug lewat form");
check("form: title", fullForm?.title === "[Bug] ");
check("form: labels [a, b]", eq(fullForm?.labels, ["bug", "needs-triage"]));
check("form: assignees list", eq(fullForm?.assignees, ["octocat"]));
check("form: 5 field", fullForm?.fields.length === 5);
check("form: markdown value block scalar", fullForm?.fields[0].type === "markdown" && (fullForm?.fields[0].value || "").includes("Terima kasih"));
check("form: textarea id dari item", fullForm?.fields[1].id === "repro" && fullForm?.fields[1].required === true);
check("form: textarea placeholder", fullForm?.fields[1].placeholder === "Tulis langkahnya");
check("form: dropdown multiple + options", fullForm?.fields[2].type === "dropdown" && fullForm?.fields[2].multiple === true && eq(fullForm?.fields[2].options, ["1.0", "2.0"]));
check("form: checkboxes options + required per opsi", fullForm?.fields[3].type === "checkboxes" && eq(fullForm?.fields[3].options, ["Saya sudah cek", "Saya pakai versi terbaru"]) && fullForm?.fields[3].checkboxOptions?.[1].required === true);
check("form: input label", fullForm?.fields[4].type === "input" && fullForm?.fields[4].label === "Sistem operasi");

// 10. Rakit body format GitHub + validasi required.
const assembled = assembleIssueBody(fullForm!, {
  repro: "1. Buka app\n2. Crash",
  versi: ["1.0", "2.0"],
  checklist: ["Saya sudah cek"],
  "sistem-operasi": "",
});
check("rakit: markdown dilewati", !assembled.includes("Terima kasih"));
check("rakit: heading + jawaban textarea", assembled.includes("### Langkah reproduksi\n\n1. Buka app\n2. Crash"));
check("rakit: dropdown multi dipisah koma", assembled.includes("### Versi\n\n1.0, 2.0"));
check("rakit: checkboxes [x]/[ ]", assembled.includes("- [x] Saya sudah cek") && assembled.includes("- [ ] Saya pakai versi terbaru"));
check("rakit: kosong opsional = _No response_", assembled.includes("### Sistem operasi\n\n_No response_"));
check("validasi: required terisi → lolos", validateIssueFormAnswers(fullForm!, { repro: "x" }).length === 0);
check("validasi: required kosong → disebut", eq(validateIssueFormAnswers(fullForm!, { repro: "  " }), ["Langkah reproduksi"]));
check("validasi: dropdown required kosong → disebut", validateIssueFormAnswers({ ...fullForm!, fields: [{ ...fullForm!.fields[2], required: true }] }, { versi: [] }).length === 1);

// 11. Tipe tak dikenal dilewati dengan error (bukan ditebak), field lain tetap jalan.
const badForm = parseIssueFormYaml("name: X\nbody:\n  - type: unknownthing\n    attributes:\n      label: A\n  - type: textarea\n    attributes:\n      label: B\n");
check("form: tipe tak dikenal → error", badForm.errors.length === 1 && badForm.errors[0].includes("unknownthing"));
check("form: field valid tetap diurai", badForm.form?.fields.length === 1 && badForm.form?.fields[0].label === "B");
const notMap = parseIssueFormYaml("- a\n- b\n");
check("form: dokumen bukan map → form null + error", notMap.form === null && notMap.errors.length > 0);

// 12. parseYamlFormTemplate (API): form + title/labels/assignees ikut keluar.
const tForm = parseYamlFormTemplate(formYml, ".github/ISSUE_TEMPLATE/bug.yml");
check("template form: is_form", tForm.is_form === true);
check("template form: body tetap kosong", tForm.body === "");
check("template form: name/about/title", tForm.name === "Bug report" && tForm.about === "Laporkan bug lewat form" && tForm.title === "[Bug] ");
check("template form: labels + assignees", eq(tForm.labels, ["bug", "needs-triage"]) && eq(tForm.assignees, ["octocat"]));
check("template form: form 5 field", tForm.form?.fields.length === 5);
const tFormBroken = parseYamlFormTemplate("- a\n- b\n", ".github/ISSUE_TEMPLATE/x.yml");
check("template form rusak: is_form + tanpa form (UI fallback)", tFormBroken.is_form === true && tFormBroken.form === undefined && (tFormBroken.form_errors?.length || 0) > 0);

if (failures) {
  console.log(`\n${failures} FAIL`);
  process.exit(1);
}
console.log("\nSemua tes template PASS");
