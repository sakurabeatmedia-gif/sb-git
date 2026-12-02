/**
 * SB Git — Issue & PR templates ala GitHub (Tim SB Git Lanjutan, ronde 6, P2-A / D-2).
 *
 * GitHub: file template di repo dipakai mengisi form saat membuat issue/PR.
 *   Issue:  .github/ISSUE_TEMPLATE/*.md, .github/ISSUE_TEMPLATE.md,
 *           docs/.github/ISSUE_TEMPLATE/*.md — plus issue form YAML
 *           (.yml/.yaml, dir yang sama) dan .github/ISSUE_TEMPLATE/config.yml
 *           (blank_issues_enabled — file konfigurasi, BUKAN template,
 *           jadi tidak pernah dikembalikan sebagai entri template).
 *   PR:     .github/PULL_REQUEST_TEMPLATE.md, .github/pull_request_template.md,
 *           docs/.github/PULL_REQUEST_TEMPLATE.md,
 *           docs/.github/pull_request_template.md, PULL_REQUEST_TEMPLATE.md,
 *           dan .github/PULL_REQUEST_TEMPLATE/*.md.
 *
 * Endpoint:
 *   GET /api/v1/repos/:owner/:repo/templates?kind=issue|pr[&ref=]
 *     → { templates: [{name, about, title, labels, assignees, path, body, is_form}],
 *         blank_allowed: boolean }
 *   Template .md: front matter YAML (name/about/title/labels/assignees)
 *   diurai dan DIHAPUS dari body — body yang dikembalikan sudah bersih,
 *   siap diisi ke form. Template form YAML (.yml) dikembalikan dengan
 *   is_form=true + struktur `form` yang sudah diurai
 *   (backend/src/issue-form-parse.ts — subset GitHub: markdown, input,
 *   textarea, dropdown, checkboxes, required, placeholder, options,
 *   multiple); `body` tetap kosong karena form dirender dari `form`,
 *   bukan dari teks.
 *
 * Fungsi parse diekspor supaya bisa diuji murni tanpa DB/git
 * (backend/tests/templates.test.ts).
 */
import type { FastifyInstance } from "fastify";
import {
  badRequest, listTreeFiles, repoBarePath, requireRepoRead, showFile,
} from "../collab-shared";
import { parseIssueFormYaml, type IssueForm } from "../issue-form-parse";

export interface RepoTemplate {
  name: string;
  about: string;
  title: string;
  labels: string[];
  assignees: string[];
  /** Path file template di repo (mis. .github/ISSUE_TEMPLATE/bug.md). */
  path: string;
  /** Isi template TANPA front matter — siap masuk ke badan issue/PR. */
  body: string;
  /** true untuk issue form YAML (.yml) — dirender sebagai form dari `form`. */
  is_form: boolean;
  /**
   * Struktur form yang sudah diurai (hanya bila is_form). `undefined`
   * bila YAML bukan map / tidak bisa diurai — UI lalu jatuh kembali ke
   * form issue kosong (bukan menebak isi form).
   */
  form?: IssueForm;
  /** Masalah parse yang membuat sebagian field dilewati (bila ada). */
  form_errors?: string[];
}

function stripQuotes(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Pecah nilai front matter jadi daftar: `[a, b]`, `a, b`, atau list `- a` (sudah dikumpulkan). */
function splitListValue(v: string): string[] {
  let t = v.trim();
  if (t.startsWith("[") && t.endsWith("]")) t = t.slice(1, -1);
  return t.split(",").map((s) => stripQuotes(s)).map((s) => s.trim()).filter(Boolean);
}

/**
 * Urai blok front matter `--- ... ---` di awal file template.
 * Mengembalikan field mentah (string, atau string[] untuk nilai list
 * YAML `- item`) + sisa isi setelah blok.
 */
export function parseTemplateFrontMatter(content: string): {
  fields: Record<string, string | string[]>;
  body: string;
} {
  const fields: Record<string, string | string[]> = {};
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { fields, body: content };
  }
  const lines = content.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") { end = i; break; }
  }
  if (end === -1) return { fields, body: content };
  let currentKey: string | null = null;
  for (const raw of lines.slice(1, end)) {
    const line = raw.replace(/\r$/, "");
    const listItem = line.match(/^\s*-\s+(.+)$/);
    if (listItem && currentKey) {
      const prev = fields[currentKey];
      const arr = Array.isArray(prev) ? prev : [];
      arr.push(stripQuotes(listItem[1]));
      fields[currentKey] = arr;
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) { currentKey = null; continue; }
    currentKey = m[1].toLowerCase();
    const value = m[2].trim();
    // Nilai kosong + baris `- ...` berikutnya = list YAML.
    fields[currentKey] = value === "" ? [] : stripQuotes(value);
  }
  // Baris list kosong (`labels:` tanpa item) jangan jadi label palsu.
  for (const k of Object.keys(fields)) {
    if (Array.isArray(fields[k]) && (fields[k] as string[]).length === 0) delete fields[k];
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\n+/, "");
  return { fields, body };
}

function fieldList(fields: Record<string, string | string[]>, key: string): string[] {
  const v = fields[key];
  if (v === undefined) return [];
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  return splitListValue(v);
}

/** Urai satu file template .md menjadi RepoTemplate. */
export function parseMarkdownTemplate(content: string, path: string): RepoTemplate {
  const { fields, body } = parseTemplateFrontMatter(content);
  const base = path.split("/").pop() || path;
  const fallbackName = base.replace(/\.md$/i, "");
  const name = typeof fields.name === "string" && fields.name ? fields.name : fallbackName;
  return {
    name,
    about: typeof fields.about === "string" ? fields.about : "",
    title: typeof fields.title === "string" ? fields.title : "",
    labels: fieldList(fields, "labels"),
    assignees: fieldList(fields, "assignees"),
    path,
    body,
    is_form: false,
  };
}

function yamlScalar(content: string, key: string): string {
  const m = content.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return m ? stripQuotes(m[1]) : "";
}

/**
 * Urai issue form YAML (.yml) — name, description, title, labels,
 * assignees (top-level) + struktur `body` sebagai form
 * (backend/src/issue-form-parse.ts). Bila YAML bukan map / tidak bisa
 * diurai, kembalikan entri form tanpa `form` (UI jatuh ke form kosong)
 * — lebih jujur daripada menebak.
 */
export function parseYamlFormTemplate(content: string, path: string): RepoTemplate {
  const base = path.split("/").pop() || path;
  const fallbackName = base.replace(/\.ya?ml$/i, "");
  const { form, errors } = parseIssueFormYaml(content);
  if (!form) {
    return {
      name: yamlScalar(content, "name") || fallbackName,
      about: yamlScalar(content, "description") || "",
      title: "",
      labels: [],
      assignees: [],
      path,
      body: "",
      is_form: true,
      form_errors: errors,
    };
  }
  return {
    name: form.name || fallbackName,
    about: form.description,
    title: form.title,
    labels: form.labels,
    assignees: form.assignees,
    path,
    body: "",
    is_form: true,
    form,
    ...(errors.length ? { form_errors: errors } : {}),
  };
}

/** `blank_issues_enabled: false` di config.yml → issue kosong dilarang. */
export function parseBlankIssuesAllowed(configContent: string | null): boolean {
  if (!configContent) return true;
  const m = configContent.match(/^blank_issues_enabled:\s*(true|false)\s*$/m);
  return m ? m[1] === "true" : true;
}

/**
 * File konfigurasi pemilih template ala GitHub — BUKAN template.
 * GitHub hanya mengenal dua nama ini di direktori ISSUE_TEMPLATE
 * (`.github/` maupun `docs/.github/`): isinya `blank_issues_enabled`
 * dan `contact_links`, tidak pernah dipakai sebagai template.
 * Tanpa pengecualian ini, config.yml bocor ke daftar template sebagai
 * entri "config" (is_form, body kosong) dan muncul sebagai kartu di
 * pemilih template New issue.
 */
export function isTemplateConfigFile(filePath: string): boolean {
  const base = (filePath.split("/").pop() || filePath).toLowerCase();
  return base === "config.yml" || base === "config.yaml";
}

const ISSUE_TEMPLATE_DIRS = [".github/ISSUE_TEMPLATE", "docs/.github/ISSUE_TEMPLATE"];
const ISSUE_SINGLE = ".github/ISSUE_TEMPLATE.md";
const PR_TEMPLATE_DIRS = [".github/PULL_REQUEST_TEMPLATE"];
const PR_SINGLE = [
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  "docs/.github/PULL_REQUEST_TEMPLATE.md",
  "docs/.github/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
];

/** Baca semua template dari satu ref (default branch bila ref kosong). */
export async function listTemplates(
  bare: string,
  ref: string,
  kind: "issue" | "pr",
): Promise<{ templates: RepoTemplate[]; blank_allowed: boolean }> {
  const templates: RepoTemplate[] = [];
  let blankAllowed = true;
  const seen = new Set<string>();
  const addFile = async (filePath: string) => {
    if (seen.has(filePath)) return;
    seen.add(filePath);
    // config.yml/config.yaml = konfigurasi pemilih template, bukan template.
    if (isTemplateConfigFile(filePath)) return;
    const raw = await showFile(bare, ref, filePath);
    if (raw === null) return;
    if (/\.ya?ml$/i.test(filePath)) {
      if (kind === "issue") templates.push(parseYamlFormTemplate(raw, filePath));
      return;
    }
    if (/\.md$/i.test(filePath)) templates.push(parseMarkdownTemplate(raw, filePath));
  };
  if (kind === "issue") {
    for (const dir of ISSUE_TEMPLATE_DIRS) {
      for (const f of await listTreeFiles(bare, ref, dir)) await addFile(f);
    }
    await addFile(ISSUE_SINGLE);
    const config = await showFile(bare, ref, ".github/ISSUE_TEMPLATE/config.yml")
      ?? await showFile(bare, ref, ".github/ISSUE_TEMPLATE/config.yaml");
    blankAllowed = parseBlankIssuesAllowed(config);
  } else {
    for (const dir of PR_TEMPLATE_DIRS) {
      for (const f of await listTreeFiles(bare, ref, dir)) await addFile(f);
    }
    for (const f of PR_SINGLE) await addFile(f);
  }
  templates.sort((a, b) => a.name.localeCompare(b.name));
  return { templates, blank_allowed: blankAllowed };
}

export function registerTemplateRoutes(app: FastifyInstance): void {
  app.get("/api/v1/repos/:owner/:repo/templates", async (req) => {
    const p = req.params as { owner: string; repo: string };
    const q = req.query as { kind?: string; ref?: string };
    if (q.kind !== undefined && q.kind !== "issue" && q.kind !== "pr") {
      throw badRequest("kind must be issue or pr");
    }
    const kind = (q.kind || "issue") as "issue" | "pr";
    const { repo } = await requireRepoRead(req, p.owner, p.repo);
    const bare = repoBarePath(repo.owner_name, repo.name, !!repo.org_id);
    const ref = (q.ref || "").trim() || `refs/heads/${repo.default_branch}`;
    return listTemplates(bare, ref, kind);
  });
}
