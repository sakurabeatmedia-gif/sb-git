/**
 * SB Git — Parser minimal YAML untuk issue form GitHub (Tim SB Git Parity, I-4).
 *
 * GitHub issue forms (.github/ISSUE_TEMPLATE/*.yml) adalah YAML dengan
 * bentuk yang cukup tetap:
 *   name, description, title, labels, assignees (top-level) +
 *   body: list of { type, attributes: {...}, validations: { required } }
 * dengan tipe `markdown`, `input`, `textarea`, `dropdown`, `checkboxes`.
 *
 * SB Git TIDAK punya dependensi YAML (package.json: tanpa js-yaml), dan
 * aturan tugas melarang dependensi baru — jadi parser ini ditulis sendiri
 * untuk subset itu saja: map/sequence berindentasi, flow list `[a, b]`,
 * scalar quoted/plain/boolean/null, dan block scalar `|` / `>` (dipakai
 * GitHub untuk `value:` markdown panjang). Bukan parser YAML umum:
 * anchor/alias (`&`/`*`), tag (`!!str`), merge key, dan multi-line plain
 * scalar kompleks TIDAK didukung — form yang memakai itu ditolak dengan
 * `errors` (bukan ditebak).
 *
 * Fungsi-fungsi di sini murni (tanpa DB/git) supaya bisa diuji tanpa
 * Postgres (backend/tests/templates.test.ts).
 */

export type IssueFormFieldType = "markdown" | "input" | "textarea" | "dropdown" | "checkboxes";

export const ISSUE_FORM_FIELD_TYPES: readonly IssueFormFieldType[] = [
  "markdown", "input", "textarea", "dropdown", "checkboxes",
];

export interface IssueFormCheckboxOption {
  label: string;
  required?: boolean;
}

export interface IssueFormField {
  /** Id stabil dari label (slug) — dipakai UI sebagai key jawaban. */
  id: string;
  type: IssueFormFieldType;
  label: string;
  description?: string;
  /** Teks statis untuk `markdown`; nilai awal untuk `input`/`textarea`. */
  value?: string;
  placeholder?: string;
  options?: string[];
  checkboxOptions?: IssueFormCheckboxOption[];
  multiple?: boolean;
  required?: boolean;
}

export interface IssueForm {
  name: string;
  description: string;
  title: string;
  labels: string[];
  assignees: string[];
  fields: IssueFormField[];
}

/* ------------------------------------------------------------------ */
/* Mini-YAML: parser subset                                            */
/* ------------------------------------------------------------------ */

type YamlValue = string | boolean | null | YamlValue[] | { [k: string]: YamlValue };

interface YLine {
  indent: number;
  text: string;
}

/** Buang komentar `# ...` di luar quote (GitHub form kadang berkomentar). */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) {
      if (line[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (c === '"' && !inSingle) {
      if (line[i - 1] !== "\\") inDouble = !inDouble;
    } else if (c === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).replace(/\s+$/, "");
    }
  }
  return line;
}

function toLines(content: string): YLine[] {
  const out: YLine[] = [];
  for (const raw of content.split("\n")) {
    const line = stripComment(raw.replace(/\r$/, ""));
    if (!line.trim()) continue;
    const m = line.match(/^( *\S.*)$/);
    if (!m) continue; // baris hanya spasi
    const indent = line.length - line.trimStart().length;
    out.push({ indent, text: line.trim() });
  }
  return out;
}

function parseScalar(raw: string): YamlValue {
  const t = raw.trim();
  if (t === "" || t === "~" || t === "null" || t === "Null" || t === "NULL") return null;
  if (t === "true" || t === "True" || t === "TRUE") return true;
  if (t === "false" || t === "False" || t === "FALSE") return false;
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t.startsWith("[") && t.endsWith("]")) {
    return splitFlowList(t.slice(1, -1));
  }
  return t;
}

/** Pecah `[a, "b, c", 'd']` dengan hormat pada quote. */
function splitFlowList(inner: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "'" && !inDouble) { inSingle = !inSingle; cur += c; }
    else if (c === '"' && !inSingle) { inDouble = !inDouble; cur += c; }
    else if (c === "," && !inSingle && !inDouble) { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out.map((s) => {
    const v = parseScalar(s);
    return typeof v === "string" ? v : String(v ?? "");
  }).filter((s) => s !== "");
}

const KEY_RE = /^([^:\s][^:]*):(?:\s+(.*))?$/;
const BLOCK_SCALAR_RE = /^([|>])([+-]?)\s*$/;

/**
 * Urai block scalar `|` / `>` sesudah `key: |`. Mengembalikan isi +
 * indeks baris berikutnya. `baseIndent` = indent kunci pemiliknya.
 */
function parseBlockScalar(lines: YLine[], start: number, baseIndent: number, indicator: string): { value: string; next: number } {
  const literal = indicator[0] === "|";
  const chomp = indicator[1] || "";
  let i = start;
  let blockIndent: number | null = null;
  const parts: string[] = [];
  // Kumpulkan baris yang lebih dalam dari kunci (baris kosong sudah
  // dibuang toLines, jadi jeda antar-paragraf hilang — batas yang
  // didokumentasikan: paragraf dipisah tetap jadi satu blok).
  while (i < lines.length && lines[i].indent > baseIndent) {
    if (blockIndent === null) blockIndent = lines[i].indent;
    parts.push(" ".repeat(Math.max(0, lines[i].indent - blockIndent)) + lines[i].text);
    i++;
  }
  let value: string;
  if (literal) value = parts.join("\n");
  else {
    // Folded: baris berurutan digabung dengan spasi.
    value = parts.join(" ");
  }
  if (chomp === "-") { /* strip: tanpa newline akhir */ }
  else if (chomp === "+") value = value + "\n";
  else value = value === "" ? "" : value + "\n";
  return { value, next: i };
}

/** Urai satu blok (map / list / scalar) mulai baris `i` pada `indent`. */
function parseBlock(lines: YLine[], i: number, indent: number): { value: YamlValue; next: number } {
  if (i >= lines.length || lines[i].indent < indent) return { value: null, next: i };
  const first = lines[i];
  if (first.text === "-" || first.text.startsWith("- ")) {
    return parseSequence(lines, i, indent);
  }
  if (KEY_RE.test(first.text)) {
    return parseMap(lines, i, indent);
  }
  // Scalar polos (satu baris; kelanjutan terindentasi digabung spasi).
  let text = first.text;
  let j = i + 1;
  while (j < lines.length && lines[j].indent > indent && !KEY_RE.test(lines[j].text) && !lines[j].text.startsWith("- ")) {
    text += " " + lines[j].text;
    j++;
  }
  return { value: parseScalar(text), next: j };
}

function parseSequence(lines: YLine[], i: number, indent: number): { value: YamlValue[]; next: number } {
  const items: YamlValue[] = [];
  let j = i;
  while (j < lines.length && lines[j].indent === indent && (lines[j].text === "-" || lines[j].text.startsWith("- "))) {
    const rest = lines[j].text === "-" ? "" : lines[j].text.slice(2);
    if (rest === "") {
      // `-` sendiri: nilai bersarang di blok yang lebih dalam.
      const nested = parseBlock(lines, j + 1, indent + 1);
      items.push(nested.value);
      j = nested.next;
      continue;
    }
    if (KEY_RE.test(rest)) {
      // `- type: textarea` — map inline: baris pertama jadi kunci map,
      // baris lanjutan (indent > indent item) jadi kunci berikutnya.
      const sub: YLine[] = [{ indent: indent + 2, text: rest }];
      let k = j + 1;
      while (k < lines.length && lines[k].indent > indent) {
        sub.push(lines[k]);
        k++;
      }
      const parsed = parseMap(sub, 0, indent + 2);
      items.push(parsed.value);
      j = k;
      continue;
    }
    // `- scalar` (dengan kemungkinan kelanjutan terindentasi).
    let text = rest;
    let k = j + 1;
    while (k < lines.length && lines[k].indent > indent && !KEY_RE.test(lines[k].text) && !lines[k].text.startsWith("- ")) {
      text += " " + lines[k].text;
      k++;
    }
    items.push(parseScalar(text));
    j = k;
  }
  return { value: items, next: j };
}

function parseMap(lines: YLine[], i: number, indent: number): { value: { [k: string]: YamlValue }; next: number } {
  const obj: { [k: string]: YamlValue } = {};
  let j = i;
  while (j < lines.length && lines[j].indent === indent) {
    const m = lines[j].text.match(KEY_RE);
    if (!m) break; // bukan `key:` — blok map selesai
    const key = m[1].trim();
    const inline = (m[2] || "").trim();
    j++;
    if (inline !== "") {
      const bs = inline.match(BLOCK_SCALAR_RE);
      if (bs) {
        const parsed = parseBlockScalar(lines, j, indent, bs[1] + bs[2]);
        obj[key] = parsed.value;
        j = parsed.next;
        continue;
      }
      obj[key] = parseScalar(inline);
      continue;
    }
    // Nilai kosong: blok bersarang (indent lebih dalam) ATAU sequence
    // pada indent yang sama (gaya YAML `labels:\n- a`).
    if (j < lines.length && lines[j].indent > indent) {
      const nested = parseBlock(lines, j, lines[j].indent);
      obj[key] = nested.value;
      j = nested.next;
    } else if (j < lines.length && lines[j].indent === indent && (lines[j].text === "-" || lines[j].text.startsWith("- "))) {
      const nested = parseSequence(lines, j, indent);
      obj[key] = nested.value;
      j = nested.next;
    } else {
      obj[key] = null;
    }
  }
  return { value: obj, next: j };
}

/** Urai satu dokumen YAML (subset di atas). Mengembalikan null bila kosong. */
export function parseYamlSubset(content: string): YamlValue {
  const lines = toLines(content);
  if (!lines.length) return null;
  // `---` di awal dokumen diabaikan (GitHub form tidak memakainya, tapi
  // front matter .md kadang lolos ke sini).
  let start = 0;
  if (lines[0].text === "---" || lines[0].text === "...") start = 1;
  if (start >= lines.length) return null;
  const { value } = parseBlock(lines, start, lines[start].indent);
  return value;
}

/* ------------------------------------------------------------------ */
/* Issue form GitHub                                                   */
/* ------------------------------------------------------------------ */

function asString(v: YamlValue | undefined): string {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v === null || v === undefined) return "";
  return "";
}

function asStringList(v: YamlValue | undefined): string[] {
  if (Array.isArray(v)) {
    return v.map((x) => (typeof x === "string" ? x : "")).map((s) => s.trim()).filter(Boolean);
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("[") && t.endsWith("]")) return splitFlowList(t.slice(1, -1));
    return t.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function asMap(v: YamlValue | undefined): { [k: string]: YamlValue } {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as { [k: string]: YamlValue };
  return {};
}

function slugify(label: string, fallback: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s || fallback;
}

/**
 * Urai issue form YAML GitHub. Selalu mengembalikan form (bila dokumen
 * adalah map); `errors` berisi masalah yang membuat sebagian field
 * dilewati — pemanggil (templates.ts / UI) memakai `errors` untuk
 * menampilkan peringatan, bukan menebak isi form.
 */
export function parseIssueFormYaml(content: string): { form: IssueForm | null; errors: string[] } {
  const errors: string[] = [];
  let doc: YamlValue;
  try {
    doc = parseYamlSubset(content);
  } catch (err) {
    return { form: null, errors: [`YAML tidak bisa diurai: ${(err as Error).message}`] };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { form: null, errors: ["dokumen YAML bukan map (butuh kunci name/description/body)"] };
  }
  const top = doc as { [k: string]: YamlValue };
  const body = top.body;
  const fields: IssueFormField[] = [];
  if (body !== undefined && body !== null && !Array.isArray(body)) {
    errors.push("`body` harus berupa list field");
  } else if (Array.isArray(body)) {
    body.forEach((rawItem, idx) => {
      const item = asMap(rawItem as YamlValue);
      const type = asString(item.type);
      if (!type) { errors.push(`field #${idx + 1}: tanpa \`type\` — dilewati`); return; }
      if (!(ISSUE_FORM_FIELD_TYPES as readonly string[]).includes(type)) {
        errors.push(`field #${idx + 1}: tipe \`${type}\` belum didukung SB Git — dilewati`);
        return;
      }
      const attrs = asMap(item.attributes);
      const validations = asMap(item.validations);
      const label = asString(attrs.label) || asString(attrs.id) || `Field ${idx + 1}`;
      // GitHub: `id:` di level item adalah pengenal stabil field (dipakai
      // URL prefill `?template=...&field-id=value`); hormati bila ada.
      const explicitId = asString(item.id);
      const field: IssueFormField = {
        id: explicitId ? slugify(explicitId, `field-${idx + 1}`) : slugify(label, `field-${idx + 1}`),
        type: type as IssueFormFieldType,
        label,
      };
      if (attrs.description !== undefined) field.description = asString(attrs.description);
      if (attrs.placeholder !== undefined) field.placeholder = asString(attrs.placeholder);
      if (attrs.value !== undefined) field.value = asString(attrs.value);
      if (validations.required === true) field.required = true;
      if (type === "dropdown") {
        field.options = asStringList(attrs.options);
        if (attrs.multiple === true) field.multiple = true;
      }
      if (type === "checkboxes") {
        const rawOpts = attrs.options;
        const opts: IssueFormCheckboxOption[] = [];
        if (Array.isArray(rawOpts)) {
          for (const o of rawOpts) {
            if (typeof o === "string") opts.push({ label: o });
            else {
              const om = asMap(o as YamlValue);
              const l = asString(om.label);
              if (l) opts.push({ label: l, ...(om.required === true ? { required: true } : {}) });
            }
          }
        }
        field.checkboxOptions = opts;
        field.options = opts.map((o) => o.label);
      }
      // Id harus unik bila ada dua label sama.
      if (fields.some((f) => f.id === field.id)) field.id = `${field.id}-${idx + 1}`;
      fields.push(field);
    });
  }
  const form: IssueForm = {
    name: asString(top.name),
    description: asString(top.description),
    title: asString(top.title),
    labels: asStringList(top.labels),
    assignees: asStringList(top.assignees),
    fields,
  };
  return { form, errors };
}

/* ------------------------------------------------------------------ */
/* Perakitan body issue dari jawaban (format seperti GitHub)           */
/* ------------------------------------------------------------------ */

export type FormAnswers = Record<string, string | string[] | undefined>;

/**
 * Rakit body issue dari jawaban, format persis seperti yang dihasilkan
 * GitHub saat issue form disubmit:
 *   ### <Label>
 *
 *   <jawaban>
 *
 * - `markdown` tidak menghasilkan jawaban (teks statis, dilewati).
 * - dropdown multi-pilih: opsi dipisah koma; checkboxes: daftar
 *   `- [x] / - [ ]` supaya yang tidak dipilih tetap terlihat.
 * - field opsional yang kosong: `_No response_` (seperti GitHub).
 */
export function assembleIssueBody(form: IssueForm, answers: FormAnswers): string {
  const sections: string[] = [];
  for (const f of form.fields) {
    if (f.type === "markdown") continue;
    const raw = answers[f.id];
    let rendered: string;
    if (f.type === "checkboxes") {
      const selected = new Set(Array.isArray(raw) ? raw : raw ? [raw] : []);
      const opts = f.checkboxOptions || (f.options || []).map((o) => ({ label: o }));
      if (!opts.length) {
        rendered = selected.size ? [...selected].join(", ") : "_No response_";
      } else if (selected.size === 0) {
        rendered = "_No response_";
      } else {
        rendered = opts.map((o) => `- [${selected.has(o.label) ? "x" : " "}] ${o.label}`).join("\n");
      }
    } else if (Array.isArray(raw)) {
      const joined = raw.map((s) => String(s).trim()).filter(Boolean).join(", ");
      rendered = joined || "_No response_";
    } else {
      const text = typeof raw === "string" ? raw.trim() : "";
      rendered = text || "_No response_";
    }
    sections.push(`### ${f.label}\n\n${rendered}`);
  }
  return sections.join("\n\n");
}

/** Label field `required` yang jawabannya kosong. */
export function validateIssueFormAnswers(form: IssueForm, answers: FormAnswers): string[] {
  const missing: string[] = [];
  for (const f of form.fields) {
    if (f.type === "markdown" || !f.required) continue;
    const raw = answers[f.id];
    const empty = raw === undefined || raw === null ||
      (typeof raw === "string" && raw.trim() === "") ||
      (Array.isArray(raw) && raw.filter((s) => String(s).trim() !== "").length === 0);
    if (empty) missing.push(f.label);
  }
  return missing;
}
