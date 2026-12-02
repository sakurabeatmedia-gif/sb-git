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

if (failures) {
  console.log(`\n${failures} FAIL`);
  process.exit(1);
}
console.log("\nSemua tes template PASS");
