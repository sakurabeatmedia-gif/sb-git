import { useState } from 'react';
import { api, getStoredUser, goLogin, labelColor, labelName, listOf, unwrap, type Issue, type IssueComment, type Label, type Milestone, type RepoTemplate } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, Empty, ErrorBox, Input, Loading, Markdown, PageTitle, Select, SignInPrompt, StateBadge, Textarea, timeAgo } from '../components/ui';
import { Reactions } from '../components/Reactions';
import { IssueForm, type IssueFormData } from '../components/IssueForm';
import { navigate } from '../lib/router';

/** Struktur form YAML dari GET /templates (lihat components/IssueForm.tsx). */
function templateForm(t: RepoTemplate): IssueFormData | undefined {
  return (t as unknown as { form?: IssueFormData }).form;
}
function templateFormErrors(t: RepoTemplate): string[] {
  return (t as unknown as { form_errors?: string[] }).form_errors || [];
}

export function IssuesPage({ owner, repo }: { owner: string; repo: string }) {
  const [state, setState] = useState('open');
  const [q, setQ] = useState('');
  const [label, setLabel] = useState('');
  const [assignee, setAssignee] = useState('');
  const [author, setAuthor] = useState('');
  const [query, setQuery] = useState('');
  const params = new URLSearchParams({ state });
  if (query) params.set('q', query);
  if (label) params.set('label', label);
  if (assignee) params.set('assignee', assignee);
  if (author) params.set('author', author);
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/issues?${params.toString()}`), [state, query, label, assignee, author]);
  const labels = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/labels`));
  const issues = listOf<Issue>(res.data);
  const labelList = listOf<Label>(labels.data);

  return (
    <div>
      <PageTitle
        title="Issues"
        subtitle={`${owner}/${repo}`}
        actions={<Button variant="success" onClick={() => {
          const target = `#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/new`;
          if (!getStoredUser()) { goLogin(target); return; }
          navigate(target);
        }}>New issue</Button>}
      />
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(q); }}>
        <Input className="max-w-xs" placeholder="Search issues…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="open">Open</option><option value="closed">Closed</option><option value="all">All</option>
        </Select>
        <Select value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Label">
          <option value="">All labels</option>
          {labelList.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}
        </Select>
        <Input className="max-w-32" placeholder="Assignee" value={assignee} onChange={(e) => setAssignee(e.target.value)} />
        <Input className="max-w-32" placeholder="Author" value={author} onChange={(e) => setAuthor(e.target.value)} />
        <Button type="submit">Filter</Button>
      </form>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && issues.length === 0 && <Empty title="No issues found" hint="Create the first issue for this repository." />}
      <ul className="space-y-2">
        {issues.map((it) => (
          <Card key={it.number} className="px-4 py-3">
            <div className="flex items-start gap-3">
              <StateBadge state={it.state} />
              <div className="min-w-0 flex-1">
                <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${it.number}`} className="text-sm font-semibold">{it.title}</a>
                <p className="mt-0.5 text-xs text-[#7d8590]">
                  #{it.number} opened {timeAgo(it.created_at)} by {it.author ?? it.user ?? ''} · {it.comments_count ?? it.comments ?? 0} comments
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {(it.labels ?? []).map((l) => <Badge key={labelName(l)} color={labelColor(l) ?? '#58a6ff'}>{labelName(l)}</Badge>)}
                </div>
              </div>
            </div>
          </Card>
        ))}
      </ul>
    </div>
  );
}

export function NewIssuePage({ owner, repo }: { owner: string; repo: string }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [labels, setLabels] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Template issue ala GitHub (ronde 6, P2-A / D-2): bila repo punya
  // file .github/ISSUE_TEMPLATE/*, tampilkan pemilih template dulu —
  // isi template masuk ke judul + badan issue (label template ikut
  // dikirim; hanya label yang sudah ada di repo yang diterapkan).
  const [chosen, setChosen] = useState<RepoTemplate | 'blank' | null>(null);
  const tpl = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/templates?kind=issue`), []);
  const templates = listOf<RepoTemplate>(tpl.data);
  const blankAllowed = (tpl.data as { blank_allowed?: unknown } | null)?.blank_allowed !== false;

  function choose(t: RepoTemplate) {
    setChosen(t);
    if (t.title) setTitle(t.title);
    setBody(t.body ?? '');
    setLabels(t.labels ?? []);
  }
  function chooseBlank() {
    setChosen('blank');
    setTitle('');
    setBody('');
    setLabels([]);
  }
  function changeTemplate() {
    setChosen(null);
    setTitle('');
    setBody('');
    setLabels([]);
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/issues`, { body: { title, body, labels: labels.length ? labels : undefined } });
      const created = unwrap<Issue>(r, 'issue');
      if (!created?.number) throw new Error('Issue created, but the server did not return its number.');
      navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${created.number}`);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  // Submit dari issue form YAML: body sudah dirakit format GitHub oleh
  // IssueForm; assignee REST hanya satu (ambil yang pertama dari form).
  async function submitForm(args: { title: string; body: string; labels: string[]; assignees: string[] }) {
    setBusy(true);
    setError('');
    try {
      const r = await api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/issues`, { body: { title: args.title, body: args.body, labels: args.labels.length ? args.labels : undefined, assignee: args.assignees[0] || undefined } });
      const created = unwrap<Issue>(r, 'issue');
      if (!created?.number) throw new Error('Issue created, but the server did not return its number.');
      navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${created.number}`);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  // Ada template tapi belum dipilih → halaman pilih template (ala GitHub).
  if (templates.length > 0 && chosen === null) {
    return (
      <div className="max-w-2xl">
        <PageTitle title="New issue" subtitle={`${owner}/${repo} — choose a template`} />
        <div className="space-y-2">
          {templates.map((t) => {
            const form = templateForm(t);
            const formErrors = templateFormErrors(t);
            return (
            <Card key={t.path} className="flex items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold">{t.name}</p>
                {t.about && <p className="mt-0.5 text-xs text-[#7d8590]">{t.about}</p>}
                {t.is_form && form && <p className="mt-0.5 text-xs text-[#7d8590]">Issue form (YAML) — {form.fields.length} field{form.fields.length === 1 ? '' : 's'}.</p>}
                {t.is_form && !form && <p className="mt-0.5 text-xs text-[#f85149]">Issue form (YAML) — tidak bisa diurai, akan dibuka sebagai blank issue.</p>}
                {formErrors.length > 0 && <p className="mt-0.5 text-xs text-[#d29922]">Sebagian field dilewati: {formErrors.join('; ')}</p>}
                <p className="mt-0.5 text-xs text-[#7d8590]">{t.path}</p>
              </div>
              <Button onClick={() => choose(t)}>Use template</Button>
            </Card>
            );
          })}
          {blankAllowed && (
            <Card className="flex items-start justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-sm font-semibold">Open a blank issue</p>
                <p className="mt-0.5 text-xs text-[#7d8590]">No template — describe the issue freely.</p>
              </div>
              <Button onClick={chooseBlank}>Open a blank issue</Button>
            </Card>
          )}
          {!blankAllowed && <p className="text-xs text-[#7d8590]">Blank issues are disabled for this repository (see .github/ISSUE_TEMPLATE/config.yml).</p>}
        </div>
      </div>
    );
  }
  // Template form YAML yang berhasil diurai → render sebagai FORM ASLI
  // (bukan textarea). Bila form tidak ada (YAML gagal diurai), jatuh ke
  // form issue biasa di bawah.
  const chosenTpl = chosen && chosen !== 'blank' ? chosen : null;
  const chosenForm = chosenTpl && chosenTpl.is_form ? templateForm(chosenTpl) : undefined;
  if (chosenForm && chosenTpl) {
    return (
      <div className="max-w-2xl">
        <PageTitle title="New issue" subtitle={`${owner}/${repo}`} />
        <Card className="p-5">
          <p className="mb-3 text-sm text-[#7d8590]">
            Using template: <span className="font-semibold text-[#e6edf3]">{chosenTpl.name}</span>
            {chosenTpl.labels && chosenTpl.labels.length > 0 && <> · labels: {chosenTpl.labels.join(', ')}</>}
            {' '}<button type="button" className="text-[#58a6ff] underline" onClick={changeTemplate}>Change template</button>
          </p>
          {templateFormErrors(chosenTpl).length > 0 && (
            <p className="mb-3 text-xs text-[#d29922]">Sebagian field dilewati: {templateFormErrors(chosenTpl).join('; ')}</p>
          )}
          <IssueForm form={chosenForm} initialTitle={title} busy={busy} error={error} onSubmit={submitForm} />
        </Card>
      </div>
    );
  }
  return (
    <div className="max-w-2xl">
      <PageTitle title="New issue" subtitle={`${owner}/${repo}`} />
      <Card className="p-5">
        {chosen && chosen !== 'blank' && (
          <p className="mb-3 text-sm text-[#7d8590]">
            Using template: <span className="font-semibold text-[#e6edf3]">{chosen.name}</span>
            {labels.length > 0 && <> · labels: {labels.join(', ')}</>}
            {' '}<button type="button" className="text-[#58a6ff] underline" onClick={changeTemplate}>Change template</button>
          </p>
        )}
        <form onSubmit={submit} className="space-y-4">
          <label className="block text-sm"><span className="mb-1 block">Title *</span><Input value={title} onChange={(e) => setTitle(e.target.value)} required /></label>
          <label className="block text-sm"><span className="mb-1 block">Body (Markdown)</span><Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={10} /></label>
          {error && <p className="text-sm text-[#f85149]">{error}</p>}
          <Button type="submit" variant="success" disabled={busy}>{busy ? 'Creating…' : 'Submit new issue'}</Button>
        </form>
      </Card>
    </div>
  );
}

export function IssueDetailPage({ owner, repo, number }: { owner: string; repo: string; number: number }) {
  const me = getStoredUser();
  const [comment, setComment] = useState('');
  const [msg, setMsg] = useState('');
  const issue = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/issues/${number}`));
  const comments = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/issues/${number}/comments`));
  const labels = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/labels`));
  const milestones = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/milestones`));
  // GET /issues/:number mengembalikan {issue, comments} — unwrap.
  const it = unwrap<Issue>(issue.data, 'issue');
  const commentList = listOf<IssueComment>(comments.data);

  async function postComment(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/issues/${number}/comments`, { body: { body: comment } });
      setComment('');
      comments.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function setState(state: 'open' | 'closed') {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/issues/${number}`, { method: 'PATCH', body: { state } });
      issue.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function setAssignee(username: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/issues/${number}`, { method: 'PATCH', body: { assignees: username ? [username] : [] } });
      issue.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (issue.loading) return <Loading />;
  if (issue.error) return <ErrorBox err={issue.error} onRetry={issue.reload} />;
  if (!it) return <Empty title="Issue not found" />;

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="lg:col-span-2">
        <PageTitle title={it.title} subtitle={`#${it.number} · ${it.state} · opened ${timeAgo(it.created_at)} by ${it.author ?? it.user ?? ''}`} />
        <Card className="p-4">
          {it.body ? <Markdown source={it.body} /> : <p className="text-sm text-[#7d8590]">No description provided.</p>}
          <Reactions owner={owner} repo={repo} subjectType="issue" subjectId={it.id ? String(it.id) : null} />
        </Card>
        <h2 className="mb-2 mt-6 text-base font-semibold">Comments ({commentList.length})</h2>
        {comments.error && <ErrorBox err={comments.error} onRetry={comments.reload} />}
        <ul className="space-y-3">
          {commentList.map((c, i) => (
            <Card key={String(c.id ?? i)} className="p-4">
              <p className="text-xs text-[#7d8590]">{c.author ?? c.user ?? ''} · {timeAgo(c.created_at)}</p>
              <div className="mt-1"><Markdown source={c.body} /></div>
              <Reactions owner={owner} repo={repo} subjectType="issue_comment" subjectId={c.id ? String(c.id) : null} />
            </Card>
          ))}
          {commentList.length === 0 && !comments.loading && !comments.error && <p className="text-sm text-[#7d8590]">No comments yet.</p>}
        </ul>
        <Card className="mt-4 p-4">
          {me ? (
            <form onSubmit={postComment} className="space-y-3">
              <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={5} placeholder="Leave a comment (Markdown)…" required />
              {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
              <Button type="submit" variant="success">Comment</Button>
            </form>
          ) : (
            <SignInPrompt action="comment on this issue" />
          )}
        </Card>
      </div>
      <div>
        <Card className="space-y-4 p-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-[#7d8590]">Status</p>
            <div className="mt-1 flex gap-2">
              <StateBadge state={it.state} />
              {me && (it.state === 'open'
                ? <Button onClick={() => setState('closed')}>Close issue</Button>
                : <Button onClick={() => setState('open')}>Reopen issue</Button>)}
            </div>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-[#7d8590]">Labels</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {(it.labels ?? []).map((l) => <Badge key={labelName(l)} color={labelColor(l) ?? '#58a6ff'}>{labelName(l)}</Badge>)}
              {(it.labels ?? []).length === 0 && <p className="text-sm text-[#7d8590]">None yet.</p>}
            </div>
            <p className="mt-1 text-xs text-[#7d8590]">Labels are managed in Settings → Labels (see below).</p>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-[#7d8590]">Assignees</p>
            <p className="mt-1 text-sm">{(it.assignees ?? []).join(', ') || 'No one assigned'}</p>
            {me && (
              <form className="mt-2 flex gap-1" onSubmit={(e) => { e.preventDefault(); const v = (e.currentTarget.elements.namedItem('a') as HTMLInputElement).value; setAssignee(v); }}>
                <Input name="a" placeholder="username" className="max-w-36" />
                <Button type="submit">Assign</Button>
              </form>
            )}
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-[#7d8590]">Milestone</p>
            <p className="mt-1 text-sm">{typeof it.milestone === 'string' ? it.milestone : it.milestone?.title ?? 'None'}</p>
            {milestones.data && (
              <ul className="mt-1 space-y-1">
                {listOf<Milestone>(milestones.data).map((m) => (
                  <li key={m.id ?? m.title} className="text-sm">{m.title} {m.due_on ? `· due ${m.due_on}` : ''}</li>
                ))}
              </ul>
            )}
          </div>
        </Card>
        <LabelsManager owner={owner} repo={repo} labels={listOf<Label>(labels.data)} reload={labels.reload} readOnly={!me} />
      </div>
    </div>
  );
}

function LabelsManager({ owner, repo, labels, reload, readOnly }: { owner: string; repo: string; labels: Label[]; reload: () => void; readOnly?: boolean }) {
  const [name, setName] = useState('');
  const [color, setColor] = useState('#58a6ff');
  const [msg, setMsg] = useState('');
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/labels`, { body: { name, color } });
      setName('');
      reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(id: string | number | undefined, name: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/labels/${encodeURIComponent(String(id ?? name))}`, { method: 'DELETE' });
      reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="mt-4 p-4">
      <h3 className="text-sm font-semibold">Labels</h3>
      <ul className="mt-2 space-y-1">
        {labels.map((l) => (
          <li key={l.id ?? l.name} className="flex items-center justify-between text-sm">
            <Badge color={l.color ?? '#58a6ff'}>{l.name}</Badge>
            {!readOnly && <Button variant="ghost" onClick={() => remove(l.id, l.name)}>Delete</Button>}
          </li>
        ))}
        {labels.length === 0 && <li className="text-sm text-[#7d8590]">No labels yet.</li>}
      </ul>
      {!readOnly && (
        <form onSubmit={create} className="mt-3 flex gap-1">
          <Input placeholder="New label" value={name} onChange={(e) => setName(e.target.value)} required />
          <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Label color" className="h-9 w-10 rounded border border-[#30363d] bg-[#0d1117]" />
          <Button type="submit">Add</Button>
        </form>
      )}
      {msg && <p className="mt-1 text-xs text-[#f85149]">{msg}</p>}
    </Card>
  );
}
