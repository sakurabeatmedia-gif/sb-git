import { useEffect, useState } from 'react';
import { api, getStoredUser, goLogin, listOf, unwrap, type IssueComment, type PullRequest, type RepoTemplate } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, Markdown, PageTitle, Select, SignInPrompt, StateBadge, Textarea, timeAgo } from '../components/ui';
import { Reactions } from '../components/Reactions';
import { navigate } from '../lib/router';

export function PullsPage({ owner, repo }: { owner: string; repo: string }) {
  const [state, setState] = useState('open');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/pulls?state=${state}`), [state]);
  const pulls = listOf<PullRequest>(res.data);
  return (
    <div>
      <PageTitle
        title="Pull requests"
        subtitle={`${owner}/${repo}`}
        actions={<Button variant="success" onClick={() => {
          const target = `#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/new`;
          if (!getStoredUser()) { goLogin(target); return; }
          navigate(target);
        }}>New pull request</Button>}
      />
      <div className="mb-4 flex gap-2">
        <Select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="open">Open</option><option value="closed">Closed</option><option value="all">All</option>
        </Select>
      </div>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && pulls.length === 0 && <Empty title="No pull requests" hint="Open a pull request to propose changes from a branch." />}
      <ul className="space-y-2">
        {pulls.map((p) => (
          <Card key={p.number} className="px-4 py-3">
            <div className="flex items-start gap-3">
              <StateBadge state={p.draft ? 'draft' : p.state} />
              <div className="min-w-0 flex-1">
                <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${p.number}`} className="text-sm font-semibold">{p.title}</a>
                <p className="mt-0.5 text-xs text-[#7d8590]">
                  #{p.number} opened {timeAgo(p.created_at)} by {p.author ?? ''} · {p.base ?? p.base_branch ?? ''} ← {p.head ?? p.head_branch ?? ''}
                </p>
              </div>
            </div>
          </Card>
        ))}
      </ul>
    </div>
  );
}

export function NewPullPage({ owner, repo }: { owner: string; repo: string }) {
  const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
  const [base, setBase] = useState(q.get('base') ?? 'main');
  const [head, setHead] = useState(q.get('head') ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // P-9: head repo — repo ini sendiri (default) atau salah satu fork-nya.
  // Daftar fork dari GET /forks (repoJson membawa full_name "owner/repo").
  const forksRes = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/forks`), []);
  const forks = listOf<Record<string, unknown>>(forksRes.data);
  const [headRepo, setHeadRepo] = useState('');
  const headRepoFull = headRepo || `${owner}/${repo}`;
  // Template PR ala GitHub (ronde 6, P2-A / D-2): bila repo punya file
  // .github/PULL_REQUEST_TEMPLATE*, isinya dipakai mengisi badan PR —
  // otomatis bila hanya ada satu, pemilih bila ada beberapa.
  const tpl = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/templates?kind=pr`), []);
  const templates = listOf<RepoTemplate>(tpl.data);
  const [tplApplied, setTplApplied] = useState('');
  useEffect(() => {
    if (tplApplied || templates.length !== 1) return;
    setBody(templates[0].body ?? '');
    setTplApplied(templates[0].path);
  }, [templates, tplApplied]);
  const compare = useApi(
    () => head && !headRepo ? api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`) : Promise.resolve(null),
    [base, head, headRepo],
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      // P-9: bila head repo adalah fork, kirim head_repo="owner/repo"
      // (boleh juga menulis head "user:branch" — backend menerima keduanya).
      const r = await api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/pulls`, { body: { base, head, ...(headRepo ? { head_repo: headRepo } : {}), title, body, draft } });
      const created = unwrap<PullRequest>(r, 'pull');
      if (!created?.number) throw new Error('Pull request created, but the server did not return its number.');
      navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${created.number}`);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  return (
    <div className="max-w-2xl">
      <PageTitle title="New pull request" subtitle={`${owner}/${repo} — compare base and head, then describe the change`} />
      <Card className="p-5">
        <form onSubmit={submit} className="space-y-4">
          <div className="flex gap-2">
            <label className="block flex-1 text-sm"><span className="mb-1 block">Base</span><Input value={base} onChange={(e) => setBase(e.target.value)} required /></label>
            <label className="block flex-1 text-sm"><span className="mb-1 block">Head repository</span>
              <Select value={headRepo} onChange={(e) => setHeadRepo(e.target.value)}>
                <option value="">{owner}/{repo} (this repository)</option>
                {forks.map((f) => {
                  const full = String(f.full_name ?? '');
                  return <option key={full} value={full}>{full} (fork)</option>;
                })}
              </Select>
            </label>
            <label className="block flex-1 text-sm"><span className="mb-1 block">Head branch</span><Input value={head} onChange={(e) => setHead(e.target.value)} required placeholder="feature-branch" /></label>
          </div>
          <p className="text-xs text-[#7d8590]">Comparing {base} ← {headRepoFull}:{head || '…'}{headRepo ? ' (cross-fork pull request)' : ''}</p>
          {compare.data && (
            <Card className="max-h-48 overflow-auto p-3">
              <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(compare.data, null, 2)}</pre>
            </Card>
          )}
          {compare.error && <p className="text-sm text-[#7d8590]">Compare unavailable: {compare.error instanceof Error ? compare.error.message : ''}</p>}
          <label className="block text-sm"><span className="mb-1 block">Title *</span><Input value={title} onChange={(e) => setTitle(e.target.value)} required /></label>
          {templates.length > 1 && (
            <label className="block text-sm"><span className="mb-1 block">Template</span>
              <Select value={tplApplied} onChange={(e) => { const t = templates.find((x) => x.path === e.target.value); if (t) { setBody(t.body ?? ''); setTplApplied(t.path); } }}>
                <option value="">Choose a template…</option>
                {templates.map((t) => <option key={t.path} value={t.path}>{t.name}</option>)}
              </Select>
            </label>
          )}
          {templates.length === 1 && tplApplied && <p className="text-xs text-[#7d8590]">Using pull request template: {templates[0].name}</p>}
          <label className="block text-sm"><span className="mb-1 block">Body (Markdown)</span><Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={8} /></label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Create as draft pull request</label>
          {error && <p className="text-sm text-[#f85149]">{error}</p>}
          <Button type="submit" variant="success" disabled={busy || !head}>{busy ? 'Creating…' : 'Create pull request'}</Button>
        </form>
      </Card>
    </div>
  );
}

export function PullDetailPage({ owner, repo, number }: { owner: string; repo: string; number: number }) {
  const me = getStoredUser();
  const [tab, setTab] = useState<'conversation' | 'commits' | 'files'>('conversation');
  const [reviewBody, setReviewBody] = useState('');
  const [reviewState, setReviewState] = useState<'approve' | 'request_changes' | 'comment'>('comment');
  const [lineComment, setLineComment] = useState({ path: '', line: '', body: '' });
  const [mergeMethod, setMergeMethod] = useState<'merge' | 'squash' | 'rebase'>('merge');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const pr = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/pulls/${number}`));
  // GET /pulls/:number mengembalikan {pull, diff, merge_blockers, comments} — unwrap.
  const p = unwrap<PullRequest>(pr.data, 'pull');
  // Komentar PR (line comments) sebelumnya tidak ditampilkan di halaman
  // ini — tampilkan supaya bisa diberi reaksi seperti di GitHub.
  const prComments: IssueComment[] = Array.isArray((pr.data as { comments?: unknown } | null)?.comments)
    ? (pr.data as { comments: IssueComment[] }).comments
    : [];
  // B-4: merge_blockers dari GET /pulls/:number (termasuk blocker
  // percakapan belum resolved) — sebelumnya tidak ditampilkan.
  const mergeBlockers: string[] = Array.isArray((pr.data as { merge_blockers?: unknown } | null)?.merge_blockers)
    ? (pr.data as { merge_blockers: string[] }).merge_blockers
    : [];

  async function resolveComment(id: string | undefined, resolved: boolean) {
    if (!id) return;
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/comments/${id}/resolve`, { body: { resolved } });
      setMsg(resolved ? 'Conversation resolved.' : 'Conversation reopened.');
      pr.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  async function review(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/reviews`, { body: { state: reviewState, body: reviewBody } });
      setReviewBody('');
      setMsg('Review submitted.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function commentLine(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/comments`, { body: { path: lineComment.path, line: Number(lineComment.line), body: lineComment.body } });
      setLineComment({ path: '', line: '', body: '' });
      setMsg('Line comment added.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function merge() {
    setBusy(true);
    setMsg('');
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/merge`, { body: { method: mergeMethod } });
      setMsg('Pull request merged.');
      pr.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  async function closeReopen(action: 'close' | 'reopen') {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/${action}`, { method: 'POST' });
      pr.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function revert() {
    try {
      const r = await api<{ number?: number }>(`/api/v1/repos/${owner}/${repo}/pulls/${number}/revert`, { method: 'POST' });
      setMsg(r.number ? `Revert pull request #${r.number} created.` : 'Revert created (see new branch / pull request).');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  // Ronde 6, P2-A (D-1): draft PR → "Ready for review" ala GitHub.
  async function readyForReview() {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/ready`, { method: 'POST' });
      setMsg('Pull request marked ready for review.');
      pr.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (pr.loading) return <Loading />;
  if (pr.error) return <ErrorBox err={pr.error} onRetry={pr.reload} />;
  if (!p) return <Empty title="Pull request not found" />;

  const mergeable = p.mergeable;
  const blocked = p.merge_blocked_reason ?? p.mergeable_state;

  return (
    <div>
      <PageTitle
        title={p.title}
        subtitle={`#${p.number} · ${p.draft ? 'Draft' : p.state} · ${p.base ?? p.base_branch ?? ''} ← ${p.head ?? p.head_branch ?? ''} · opened ${timeAgo(p.created_at)} by ${p.author ?? ''}`}
        actions={me ? <>{p.state === 'open' ? <Button onClick={() => closeReopen('close')}>Close</Button> : <Button onClick={() => closeReopen('reopen')}>Reopen</Button>}<Button onClick={revert}>Revert</Button></> : undefined}
      />
      <div className="mb-4 flex gap-1 border-b border-[#30363d]">
        {(['conversation', 'commits', 'files'] as const).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={`px-3 py-2 text-sm capitalize ${tab === t ? 'border-b-2 border-[#f778ba] font-semibold' : 'text-[#7d8590]'}`}>{t === 'files' ? 'Files changed' : t}</button>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          {tab === 'conversation' && (
            <>
              <Card className="p-4">
                {p.body ? <Markdown source={p.body} /> : <p className="text-sm text-[#7d8590]">No description provided.</p>}
                <Reactions owner={owner} repo={repo} subjectType="pr" subjectId={p.id ? String(p.id) : null} />
              </Card>
              <h3 className="mb-2 mt-6 text-base font-semibold">Comments ({prComments.length})</h3>
              <ul className="space-y-3">
                {prComments.map((c, i) => {
                  const resolved = (c as IssueComment & { resolved?: boolean }).resolved === true;
                  return (
                  <Card key={String(c.id ?? i)} className="p-4">
                    <p className="text-xs text-[#7d8590]">{c.author ?? c.user ?? ''} · {timeAgo(c.created_at)}{resolved ? ' · Resolved' : ''}</p>
                    <div className="mt-1"><Markdown source={c.body} /></div>
                    <div className="mt-2 flex items-center gap-2">
                      <Reactions owner={owner} repo={repo} subjectType="pr_comment" subjectId={c.id ? String(c.id) : null} />
                      {me && p.state === 'open' && (
                        <Button variant="ghost" onClick={() => resolveComment(c.id ? String(c.id) : undefined, !resolved)}>
                          {resolved ? 'Reopen conversation' : 'Resolve conversation'}
                        </Button>
                      )}
                    </div>
                  </Card>
                  );
                })}
                {prComments.length === 0 && <li className="text-sm text-[#7d8590]">No comments yet.</li>}
              </ul>
            </>
          )}
          {tab !== 'conversation' && (
            <Card className="p-4">
              <p className="text-sm text-[#7d8590]">
                {tab === 'commits' ? 'Commits on this pull request are listed by the backend in the pull request detail.' : 'The file diff is computed by the backend (three-dot diff from merge-base).'}
              </p>
              <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(p, null, 2)}</pre>
            </Card>
          )}

          <Card className="mt-4 p-4">
            <h3 className="mb-2 text-sm font-semibold">Submit a review</h3>
            {me ? (
              <form onSubmit={review} className="space-y-3">
                <Select value={reviewState} onChange={(e) => setReviewState(e.target.value as typeof reviewState)}>
                  <option value="comment">Comment</option>
                  <option value="approve">Approve</option>
                  <option value="request_changes">Request changes</option>
                </Select>
                <Textarea value={reviewBody} onChange={(e) => setReviewBody(e.target.value)} rows={3} placeholder="Review comment…" />
                <Button type="submit">Submit review</Button>
              </form>
            ) : (
              <SignInPrompt action="review this pull request" />
            )}
          </Card>

          <Card className="mt-4 p-4">
            <h3 className="mb-2 text-sm font-semibold">Line comment</h3>
            {me ? (
              <form onSubmit={commentLine} className="space-y-3">
                <div className="flex gap-2">
                  <Input placeholder="path/to/file.ts" value={lineComment.path} onChange={(e) => setLineComment({ ...lineComment, path: e.target.value })} required />
                  <Input placeholder="Line" value={lineComment.line} onChange={(e) => setLineComment({ ...lineComment, line: e.target.value })} required className="max-w-24" />
                </div>
                <Textarea value={lineComment.body} onChange={(e) => setLineComment({ ...lineComment, body: e.target.value })} rows={2} placeholder="Comment on this line…" required />
                <Button type="submit">Add line comment</Button>
              </form>
            ) : (
              <SignInPrompt action="comment on lines in this pull request" />
            )}
          </Card>
          {msg && <p className="mt-3 text-sm text-[#7d8590]">{msg}</p>}
        </div>

        <div>
          <Card className="p-4">
            <h3 className="text-sm font-semibold">Merge</h3>
            {p.state !== 'open' && <p className="mt-1 text-sm text-[#7d8590]">This pull request is {p.state}.</p>}
            {p.draft && <p className="mt-1 text-sm text-[#f85149]">Draft pull requests cannot be merged.</p>}
            {p.draft && p.state === 'open' && me && (
              <Button variant="success" onClick={readyForReview} className="mt-2 w-full justify-center">Ready for review</Button>
            )}
            {mergeable === false && (
              <p className="mt-1 text-sm text-[#f85149]">Cannot merge: {blocked ?? 'merge conflicts or failing checks'}. Resolve conflicts first (see below).</p>
            )}
            {mergeBlockers.length > 0 && (
              <ul className="mt-2 space-y-1">
                {mergeBlockers.map((b, i) => (
                  <li key={i} className="text-sm text-[#f85149]">Merge blocked: {b}</li>
                ))}
              </ul>
            )}
            {mergeable === true && mergeBlockers.length === 0 && <p className="mt-1 text-sm text-[#3fb950]">No conflicts. This branch can be merged.</p>}
            {me ? (
              <div className="mt-3 space-y-2">
                <Select value={mergeMethod} onChange={(e) => setMergeMethod(e.target.value as typeof mergeMethod)} className="w-full">
                  <option value="merge">Create a merge commit</option>
                  <option value="squash">Squash and merge</option>
                  <option value="rebase">Rebase and merge</option>
                </Select>
                <Button variant="success" onClick={merge} disabled={busy || p.state !== 'open' || !!p.draft} className="w-full justify-center">
                  {busy ? 'Merging…' : 'Merge pull request'}
                </Button>
              </div>
            ) : (
              <div className="mt-3"><SignInPrompt action="merge this pull request" /></div>
            )}
            <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-[#7d8590]">Resolve simple conflicts</h4>
            <p className="mt-1 text-xs text-[#7d8590]">
              For simple competing-line conflicts, edit the conflicting files and submit them below. Complex conflicts must be resolved on the command line.
            </p>
            {me && <ResolveForm owner={owner} repo={repo} number={number} onDone={setMsg} />}
          </Card>
        </div>
      </div>
    </div>
  );
}

function ResolveForm({ owner, repo, number, onDone }: { owner: string; repo: string; number: number; onDone: (m: string) => void }) {
  const [path, setPath] = useState('');
  const [content, setContent] = useState('');
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/pulls/${number}/resolve`, { body: { files: { [path]: content } } });
      onDone('Conflict resolution submitted.');
    } catch (err) { onDone(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <form onSubmit={submit} className="mt-2 space-y-2">
      <Input placeholder="path/to/file" value={path} onChange={(e) => setPath(e.target.value)} required />
      <Textarea placeholder="Resolved file content" value={content} onChange={(e) => setContent(e.target.value)} rows={4} required />
      <Button type="submit">Mark resolved</Button>
    </form>
  );
}
