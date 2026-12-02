import { useState } from 'react';
import { api, commitDate, listOf, unwrap, type Branch, type Commit, type Tag } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select, timeAgo } from '../components/ui';
import { VerifiedBadge, type VerificationInfo } from '../components/VerifiedBadge';

export function CommitsPage({ owner, repo, sha }: { owner: string; repo: string; sha?: string }) {
  const [ref, setRef] = useState('');
  const [author, setAuthor] = useState('');
  const [path, setPath] = useState('');
  const res = useApi(
    () => sha
      ? api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits/${sha}`)
      : api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits?ref=${encodeURIComponent(ref || 'main')}&author=${encodeURIComponent(author)}&path=${encodeURIComponent(path)}&limit=50`),
    [ref, author, path, sha],
  );
  const commits = listOf<Commit>(res.data);

  // Status verifikasi GPG (T-8): batch untuk daftar commit, tunggal
  // untuk detail commit. Dipanggil sebelum `if (sha)` supaya urutan
  // hook tetap.
  const verList = useApi(
    () => sha
      ? Promise.resolve(null)
      : api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits/verification?ref=${encodeURIComponent(ref || 'main')}&author=${encodeURIComponent(author)}&path=${encodeURIComponent(path)}&limit=50`),
    [ref, author, path, sha],
  );
  const verOne = useApi(
    () => sha
      ? api<VerificationInfo>(`/api/v1/repos/${owner}/${repo}/git/commits/${sha}/verification`)
      : Promise.resolve(null),
    [sha],
  );
  const verMap = new Map<string, VerificationInfo>();
  for (const v of listOf<VerificationInfo & { sha: string }>(verList.data)) verMap.set(v.sha, v);

  if (sha) {
    // GET /git/commits/:sha mengembalikan {commit, diff, stats} — unwrap.
    const c = unwrap<Commit>(res.data, 'commit') ?? commits[0];
    return (
      <div>
        <PageTitle title={sha.slice(0, 7)} subtitle={`${owner}/${repo} — commit detail`} />
        {res.loading && <Loading />}
        {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
        {c && !res.loading && !res.error && (
          <Card className="p-4">
            <p className="font-semibold">{c.message}</p>
            {verOne.data && (
              <p className="mt-1">
                <VerifiedBadge
                  status={verOne.data.status}
                  fingerprint={verOne.data.fingerprint ?? null}
                  signer={verOne.data.signer ?? null}
                />
              </p>
            )}
            <p className="mt-1 text-sm text-[#7d8590]">{c.author_name ?? c.author ?? ''} · {timeAgo(commitDate(c))} · {c.sha}</p>
            {(c.additions !== undefined || c.deletions !== undefined) && (
              <p className="mt-1 text-sm"><span className="text-[#3fb950]">+{c.additions ?? 0}</span> <span className="text-[#f85149]">-{c.deletions ?? 0}</span></p>
            )}
            <h3 className="mt-4 text-sm font-semibold">Files changed</h3>
            <ul className="mt-1 space-y-1">
              {(c.files ?? []).map((f) => (
                <li key={f.path} className="text-sm"><code className="text-xs">{f.path}</code> <span className="text-[#7d8590]">{f.status ?? ''} +{f.additions ?? 0}/-{f.deletions ?? 0}</span></li>
              ))}
              {(c.files ?? []).length === 0 && <li className="text-sm text-[#7d8590]">No per-file diff returned by the backend for this commit.</li>}
            </ul>
          </Card>
        )}
      </div>
    );
  }

  return (
    <div>
      <PageTitle title="Commits" subtitle={`${owner}/${repo}`} />
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => e.preventDefault()}>
        <Input className="max-w-40" placeholder="Branch (e.g. main)" value={ref} onChange={(e) => setRef(e.target.value)} />
        <Input className="max-w-40" placeholder="Author" value={author} onChange={(e) => setAuthor(e.target.value)} />
        <Input className="max-w-60" placeholder="Path filter" value={path} onChange={(e) => setPath(e.target.value)} />
      </form>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && commits.length === 0 && <Empty title="No commits found" />}
      <ul className="space-y-2">
        {commits.map((c) => {
          const v = verMap.get(c.sha);
          return (
            <Card key={c.sha} className="px-4 py-3">
              <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${c.sha}`} className="text-sm font-semibold">{c.message}</a>
              {' '}{v && <VerifiedBadge status={v.status} fingerprint={v.fingerprint ?? null} signer={v.signer ?? null} />}
              <p className="mt-0.5 text-xs text-[#7d8590]">
                {c.author_name ?? c.author ?? ''} committed {timeAgo(commitDate(c))} · <code>{c.sha.slice(0, 7)}</code>
              </p>
            </Card>
          );
        })}
      </ul>
    </div>
  );
}

export function BranchesTagsPage({ owner, repo }: { owner: string; repo: string }) {
  const [newBranch, setNewBranch] = useState('');
  const [fromRef, setFromRef] = useState('main');
  const [newTag, setNewTag] = useState('');
  const [msg, setMsg] = useState('');
  const branches = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/branches`));
  const tags = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/tags`));
  const blist = listOf<Branch>(branches.data);
  const tlist = listOf<Tag>(tags.data);

  async function createBranch() {
    setMsg('');
    try {
      await api(`/api/v1/repos/${owner}/${repo}/git/branches`, { body: { name: newBranch, from: fromRef } });
      setMsg(`Branch ${newBranch} created.`);
      branches.reload();
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }
  async function deleteBranch(name: string) {
    if (!window.confirm(`Delete branch ${name}?`)) return;
    try {
      await api(`/api/v1/repos/${owner}/${repo}/git/branches/${encodeURIComponent(name)}`, { method: 'DELETE' });
      branches.reload();
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }
  async function createTag() {
    setMsg('');
    try {
      await api(`/api/v1/repos/${owner}/${repo}/git/tags`, { body: { name: newTag, ref: fromRef } });
      setMsg(`Tag ${newTag} created.`);
      tags.reload();
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }
  async function deleteTag(name: string) {
    if (!window.confirm(`Delete tag ${name}? This cannot be undone.`)) return;
    try {
      await api(`/api/v1/repos/${owner}/${repo}/git/tags/${encodeURIComponent(name)}`, { method: 'DELETE' });
      setMsg(`Tag ${name} deleted.`);
      tags.reload();
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }

  return (
    <div>
      <PageTitle title="Branches & Tags" subtitle={`${owner}/${repo}`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="grid gap-6 md:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-2 text-base font-semibold">Branches</h2>
          {branches.loading && <Loading />}
          {branches.error && <ErrorBox err={branches.error} onRetry={branches.reload} />}
          <ul className="space-y-1">
            {blist.map((b) => (
              <li key={b.name} className="flex items-center justify-between text-sm">
                <span>{b.name} {b.protected && <span className="text-xs text-[#7d8590]">(protected)</span>}</span>
                <Button variant="ghost" onClick={() => deleteBranch(b.name)}>Delete</Button>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex gap-2">
            <Input placeholder="New branch name" value={newBranch} onChange={(e) => setNewBranch(e.target.value)} />
            <Input placeholder="From ref" value={fromRef} onChange={(e) => setFromRef(e.target.value)} className="max-w-28" />
            <Button onClick={createBranch} disabled={!newBranch}>Create</Button>
          </div>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-base font-semibold">Tags</h2>
          {tags.loading && <Loading />}
          {tags.error && <ErrorBox err={tags.error} onRetry={tags.reload} />}
          <ul className="space-y-1">
            {tlist.map((t) => (
              <li key={t.name} className="flex items-center justify-between text-sm">
                <span>{t.name} <span className="text-xs text-[#7d8590]">{t.sha?.slice(0, 7) ?? ''} {t.date ? timeAgo(t.date) : ''}</span></span>
                <Button variant="ghost" onClick={() => deleteTag(t.name)}>Delete</Button>
              </li>
            ))}
            {tlist.length === 0 && !tags.loading && !tags.error && <li className="text-sm text-[#7d8590]">No tags yet.</li>}
          </ul>
          <div className="mt-4 flex gap-2">
            <Input placeholder="New tag (e.g. v1.0.0)" value={newTag} onChange={(e) => setNewTag(e.target.value)} />
            <Button onClick={createTag} disabled={!newTag}>Create tag</Button>
          </div>
        </Card>
      </div>
    </div>
  );
}

export function ComparePage({ owner, repo, range }: { owner: string; repo: string; range: string }) {
  const [base, setBase] = useState(range?.split('...')[0] ?? 'main');
  const [head, setHead] = useState(range?.split('...')[1] ?? '');
  const res = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`),
    [base, head],
  );
  return (
    <div>
      <PageTitle title="Compare" subtitle={`${owner}/${repo} — three-dot diff from merge-base`} />
      <form className="mb-4 flex flex-wrap items-center gap-2" onSubmit={(e) => e.preventDefault()}>
        <Input className="max-w-40" value={base} onChange={(e) => setBase(e.target.value)} aria-label="Base" />
        <span className="text-[#7d8590]">...</span>
        <Input className="max-w-40" value={head} onChange={(e) => setHead(e.target.value)} aria-label="Head" />
        <Select value="" onChange={() => {}} aria-label="Create pull request">
          <option value="">Compare</option>
        </Select>
        <Button onClick={() => { window.location.hash = `#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/new?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}`; }} disabled={!head}>Create pull request</Button>
      </form>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {res.data && !res.loading && !res.error && (
        <Card className="p-4">
          <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(res.data, null, 2)}</pre>
        </Card>
      )}
    </div>
  );
}
