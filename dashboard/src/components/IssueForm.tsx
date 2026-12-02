import { useState } from 'react';
import { Button, Input, Markdown, Select, Textarea } from './ui';

/**
 * SB Git — Issue form YAML ala GitHub (Tim SB Git Parity, I-4).
 *
 * Merender struktur `form` dari GET /templates (backend/src/issue-form-parse.ts)
 * sebagai FORM ASLI: markdown statis, input, textarea, dropdown (single/multi),
 * checkboxes. Validasi `required` di sisi klien; submit merakit body issue
 * format GitHub (`### Label` + jawaban, `_No response_` bila kosong) — cerminan
 * `assembleIssueBody` backend (duplikasi kecil yang disengaja: dashboard
 * tidak boleh mengimpor kode backend).
 *
 * Tipe form didefinisikan lokal di sini (bukan di lib/api.ts) supaya
 * komponen ini mandiri: RepoTemplate di lib/api.ts belum mengenal `form`.
 */
export interface IssueFormFieldData {
  id: string;
  type: 'markdown' | 'input' | 'textarea' | 'dropdown' | 'checkboxes';
  label: string;
  description?: string;
  value?: string;
  placeholder?: string;
  options?: string[];
  checkboxOptions?: { label: string; required?: boolean }[];
  multiple?: boolean;
  required?: boolean;
}

export interface IssueFormData {
  name: string;
  description: string;
  title: string;
  labels: string[];
  assignees: string[];
  fields: IssueFormFieldData[];
}

export type FormAnswers = Record<string, string | string[]>;

/** Rakit body issue — cerminan backend assembleIssueBody (format GitHub). */
export function assembleIssueFormBody(form: IssueFormData, answers: FormAnswers): string {
  const sections: string[] = [];
  for (const f of form.fields) {
    if (f.type === 'markdown') continue;
    const raw = answers[f.id];
    let rendered: string;
    if (f.type === 'checkboxes') {
      const selected = new Set(Array.isArray(raw) ? raw : raw ? [raw] : []);
      const opts = f.checkboxOptions || (f.options || []).map((o) => ({ label: o }));
      if (!opts.length) rendered = selected.size ? [...selected].join(', ') : '_No response_';
      else if (selected.size === 0) rendered = '_No response_';
      else rendered = opts.map((o) => `- [${selected.has(o.label) ? 'x' : ' '}] ${o.label}`).join('\n');
    } else if (Array.isArray(raw)) {
      const joined = raw.map((s) => String(s).trim()).filter(Boolean).join(', ');
      rendered = joined || '_No response_';
    } else {
      const text = typeof raw === 'string' ? raw.trim() : '';
      rendered = text || '_No response_';
    }
    sections.push(`### ${f.label}\n\n${rendered}`);
  }
  return sections.join('\n\n');
}

export function validateIssueFormAnswers(form: IssueFormData, answers: FormAnswers): string[] {
  const missing: string[] = [];
  for (const f of form.fields) {
    if (f.type === 'markdown' || !f.required) continue;
    const raw = answers[f.id];
    const empty = raw === undefined || raw === null ||
      (typeof raw === 'string' && raw.trim() === '') ||
      (Array.isArray(raw) && raw.filter((s) => String(s).trim() !== '').length === 0);
    if (empty) missing.push(f.label);
  }
  return missing;
}

export function IssueForm({
  form, initialTitle, busy, error, onSubmit,
}: {
  form: IssueFormData;
  initialTitle: string;
  busy: boolean;
  error: string;
  onSubmit: (args: { title: string; body: string; labels: string[]; assignees: string[] }) => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [answers, setAnswers] = useState<FormAnswers>(() => {
    const init: FormAnswers = {};
    for (const f of form.fields) {
      if ((f.type === 'input' || f.type === 'textarea') && f.value) init[f.id] = f.value;
      if (f.type === 'dropdown' && f.multiple) init[f.id] = [];
    }
    return init;
  });
  const [validationError, setValidationError] = useState('');

  function setAnswer(id: string, v: string | string[]) {
    setAnswers((prev) => ({ ...prev, [id]: v }));
  }
  function toggleCheckbox(id: string, option: string, checked: boolean) {
    const cur = answers[id];
    const list = Array.isArray(cur) ? cur : cur ? [cur] : [];
    setAnswer(id, checked ? [...list, option] : list.filter((o) => o !== option));
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const missing = validateIssueFormAnswers(form, answers);
    if (missing.length) {
      setValidationError(`Required field missing: ${missing.join(', ')}`);
      return;
    }
    setValidationError('');
    onSubmit({
      title,
      body: assembleIssueFormBody(form, answers),
      labels: form.labels,
      assignees: form.assignees,
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <label className="block text-sm">
        <span className="mb-1 block">Title *</span>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} required placeholder={form.title || undefined} />
      </label>
      {form.fields.map((f) => {
        if (f.type === 'markdown') {
          return (
            <div key={f.id} className="rounded border border-[#30363d] bg-[#161b22] p-3 text-sm">
              {f.value ? <Markdown source={f.value} /> : null}
            </div>
          );
        }
        const req = f.required ? ' *' : '';
        return (
          <div key={f.id}>
            <label className="block text-sm">
              <span className="mb-1 block">{f.label}{req}</span>
              {f.description && <span className="mb-1 block text-xs text-[#7d8590]">{f.description}</span>}
              {f.type === 'input' && (
                <Input value={typeof answers[f.id] === 'string' ? (answers[f.id] as string) : ''} placeholder={f.placeholder} onChange={(e) => setAnswer(f.id, e.target.value)} required={!!f.required} />
              )}
              {f.type === 'textarea' && (
                <Textarea value={typeof answers[f.id] === 'string' ? (answers[f.id] as string) : ''} placeholder={f.placeholder} rows={6} onChange={(e) => setAnswer(f.id, e.target.value)} required={!!f.required} />
              )}
              {f.type === 'dropdown' && f.multiple && (
                <Select multiple value={Array.isArray(answers[f.id]) ? (answers[f.id] as string[]) : []} onChange={(e) => setAnswer(f.id, [...e.target.selectedOptions].map((o) => o.value))} required={!!f.required} className="min-h-24">
                  {(f.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                </Select>
              )}
              {f.type === 'dropdown' && !f.multiple && (
                <Select value={typeof answers[f.id] === 'string' ? (answers[f.id] as string) : ''} onChange={(e) => setAnswer(f.id, e.target.value)} required={!!f.required}>
                  <option value="">Select…</option>
                  {(f.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                </Select>
              )}
            </label>
            {f.type === 'checkboxes' && (
              <div className="space-y-1">
                {(f.checkboxOptions || (f.options || []).map((o): { label: string; required?: boolean } => ({ label: o }))).map((o) => {
                  const cur = answers[f.id];
                  const checked = Array.isArray(cur) ? cur.includes(o.label) : cur === o.label;
                  return (
                    <label key={o.label} className="flex items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => toggleCheckbox(f.id, o.label, e.target.checked)} />
                      <span>{o.label}{o.required ? ' *' : ''}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
      {(validationError || error) && <p className="text-sm text-[#f85149]">{validationError || error}</p>}
      <Button type="submit" variant="success" disabled={busy}>{busy ? 'Creating…' : 'Submit new issue'}</Button>
    </form>
  );
}
