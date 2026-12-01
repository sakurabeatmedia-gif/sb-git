import { useEffect, useState } from 'react';
import { api, apiText, getStoredUser, listOf, starCount, forkCount, type Commit, type Repo, type TreeEntry } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, Empty, ErrorBox, Loading, Markdown, Select, timeAgo } from '../components/ui';

export default function RepoCode({ owner, repo }: { owner: string; repo: string }) {
  const me = getStoredUser();
  const [ref, setRef] = useState('');
  const [path, setPath] = useState('');
  const [copied, setCopied] = useState('');
  const [starred, setStarred] = useState(false);
  const [watching, setWatching] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [forkMsg, setForkMsg] = useState('');
  const [addOpen, setAddOpen] = useState(false);

  const detail = useApi(() => api<Repo>(`/api/v1/repos/${owner}/${repo}`));
  const branches = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/branches`));
  const tree = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/tree?ref=${encodeURIComponent(ref || detail.data?.default_branch || 'main')}&path=${encodeURIComponent(path)}`),
    [ref, path, detail.data?.default_branch],
  );
  const commits = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits?ref=${encodeURIComponent(ref || detail.data?.default_branch || 'main')}&limit=5`),
    [ref, detail.data?.default_branch],
  );
  const readme = useApi(
    () => apiText(`/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(ref || detail.data?.default_branch || 'main')}/README.md`).catch(() => ''),
    [ref, detail.data?.default_branch],
  );

  const r = detail.data;
  const branchList = listOf<{ name: string }>(branches.data).map((b) => b.name);

  // The repo detail payload is { repo: {...} } with a `pinned` flag for
  // the viewer; sync the button state from it when it loads.
  useEffect(() => {
    const p = (detail.data as unknown as { repo?: Repo } | null)?.repo?.pinned;
    if (typeof p === 'boolean') setPinned(p);
  }, [detail.data]);
  const currentRef = ref || r?.default_branch || 'main';
  const entries = listOf<TreeEntry>(tree.data);
  const latest = listOf<Commit>(commits.data)[0];
  const base = window.location.origin;
  const httpsUrl = `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
  const sshUrl = `git@sb-git:${owner}/${repo}.git`;

  const copy = async (label: string, text: string) => {
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };

  async function toggleStar() {
    try {
      if (starred) await api(`/api/v1/repos/${owner}/${repo}/star`, { method: 'DELETE' });
      else await api(`/api/v1/repos/${owner}/${repo}/star`, { method: 'POST' });
      setStarred(!starred);
      detail.reload();
    } catch { /* error surfaces on reload */ }
  }
  async function toggleWatch() {
    try {
      if (watching) await api(`/api/v1/repos/${owner}/${repo}/watch`, { method: 'DELETE' });
      else await api(`/api/v1/repos/${owner}/${repo}/watch`, { method: 'POST' });
      setWatching(!watching);
    } catch { /* ignore */ }
  }
  async function togglePin() {
    try {
      if (pinned) await api(`/api/v1/repos/${owner}/${repo}/pin`, { method: 'DELETE' });
      else await api(`/api/v1/repos/${owner}/${repo}/pin`, { method: 'POST' });
      setPinned(!pinned);
      detail.reload();
    } catch { /* error surfaces on reload */ }
  }
  async function fork() {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/fork`, { method: 'POST', body: {} });
      setForkMsg('Fork created under your account.');
    } catch (e) {
      setForkMsg(e instanceof Error ? e.message : String(e));
    }
  }

  if (detail.loading) return <Loading />;
  if (detail.error) return <ErrorBox err={detail.error} onRetry={detail.reload} />;
  if (!r) return <Empty title="Repository not found" />;

  const crumbs = path ? path.split('/').filter(Boolean) : [];

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="lg:col-span-2">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select value={currentRef} onChange={(e) => { setRef(e.target.value); setPath(''); }} aria-label="Branch">
            {branchList.length === 0 && <option value={currentRef}>{currentRef}</option>}
            {branchList.map((b) => <option key={b} value={b}>{b}</option>)}
          </Select>
          <span className="text-sm text-[#7d8590]">
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`}>{branchList.length || ''} branches</a>
            {' · '}
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tags`}>tags</a>
          </span>
          <div className="ml-auto flex gap-2">
            <Button onClick={toggleStar}>{starred ? 'Unstar' : 'Star'} ({starCount(r)})</Button>
            <Button onClick={toggleWatch}>{watching ? 'Unwatch' : 'Watch'}</Button>
            {me?.username === owner && (
              <Button onClick={togglePin}>{pinned ? 'Unpin' : 'Pin'}</Button>
            )}
            <Button onClick={fork}>Fork ({forkCount(r)})</Button>
          </div>
        </div>
        {forkMsg && <p className="mb-2 text-sm text-[#7d8590]">{forkMsg}</p>}

        <Card>
          <div className="flex items-center justify-between border-b border-[#30363d] px-4 py-2 text-sm">
            <span className="min-w-0 truncate">
              {latest ? <>{latest.author_name ?? latest.author ?? ''} — {latest.message}</> : 'No commits yet'}
            </span>
            {latest && <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`} className="ml-2 shrink-0 text-xs">{listOf(commits.data).length} commits</a>}
          </div>
          <div className="px-4 py-2 text-sm">
            {path && (
              <p className="mb-1 text-[#7d8590]">
                <button type="button" className="text-[#58a6ff]" onClick={() => setPath('')}>{repo}</button>
                {crumbs.map((c, i) => (
                  <span key={i}> / <button type="button" className="text-[#58a6ff]" onClick={() => setPath(crumbs.slice(0, i + 1).join('/'))}>{c}</button></span>
                ))}
              </p>
            )}
            {tree.loading && <Loading />}
            {tree.error && <ErrorBox err={tree.error} onRetry={tree.reload} />}
            {!tree.loading && !tree.error && entries.length === 0 && <Empty title="This directory is empty" />}
            <ul>
              {entries.map((e) => (
                <li key={e.path} className="flex items-center gap-2 border-t border-[#21262d] py-1.5 first:border-t-0">
                  {e.type === 'tree' ? (
                    <button type="button" className="text-[#58a6ff]" onClick={() => setPath(e.path)}>{e.name}/</button>
                  ) : (
                    <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(currentRef)}/${e.path.split('/').map(encodeURIComponent).join('/')}`}>{e.name}</a>
                  )}
                  {e.size !== undefined && e.type !== 'tree' && <span className="ml-auto text-xs text-[#7d8590]">{e.size} bytes</span>}
                </li>
              ))}
            </ul>
          </div>
        </Card>

        <div className="mt-4 flex gap-2">
          <div className="relative">
            <Button onClick={() => setAddOpen((v) => !v)}>Add file ▾</Button>
            {addOpen && (
              <div className="absolute left-0 z-10 mt-1 w-48 overflow-hidden rounded-md border border-[#30363d] bg-[#161b22] shadow-lg">
                <a
                  href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/file/new?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(currentRef)}`}
                  onClick={() => setAddOpen(false)}
                  className="block px-3 py-2 text-sm text-[#e6edf3] hover:bg-[#21262d]"
                >Create new file</a>
                <a
                  href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/upload?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(currentRef)}`}
                  onClick={() => setAddOpen(false)}
                  className="block px-3 py-2 text-sm text-[#e6edf3] hover:bg-[#21262d]"
                >Upload files</a>
              </div>
            )}
          </div>
          <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={`#/search?q=${encodeURIComponent(`repo:${owner}/${repo}`)}&type=code`}>Search code in this repo</a>
        </div>

        {readme.data ? (
          <Card className="mt-4 p-5">
            <h2 className="mb-2 border-b border-[#30363d] pb-2 text-base font-semibold">README.md</h2>
            <Markdown source={readme.data} />
          </Card>
        ) : null}
      </div>

      <div>
        <Card className="p-4">
          <h2 className="text-sm font-semibold">About</h2>
          {r.description && <p className="mt-1 text-sm text-[#7d8590]">{r.description}</p>}
          {(r.website || r.homepage) && <a href={r.website ?? r.homepage} target="_blank" rel="noreferrer" className="mt-1 block break-all text-sm">{r.website ?? r.homepage}</a>}
          <div className="mt-2 flex flex-wrap gap-1">
            {(r.topics ?? []).map((t) => <Badge key={t}>{t}</Badge>)}
          </div>
          <p className="mt-3 text-sm text-[#7d8590]">
            {starCount(r)} stars · {forkCount(r)} forks · {r.open_issues ?? r.open_issues_count ?? 0} open issues
          </p>
          <p className="mt-1 text-sm text-[#7d8590]">Default branch: {r.default_branch ?? 'main'}</p>
          <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings`} className="mt-2 inline-block text-sm">Edit About (description, website, topics)</a>
        </Card>

        <Card className="mt-4 p-4">
          <h2 className="text-sm font-semibold">Clone</h2>
          <p className="mt-1 text-xs text-[#7d8590]">HTTPS (works now). SSH transport is not yet implemented — keys stored in Settings are kept for a future release.</p>
          {[
            ['HTTPS', httpsUrl],
            ['SSH', sshUrl],
          ].map(([label, url]) => (
            <div key={label} className="mt-2">
              <p className="text-xs text-[#7d8590]">{label}</p>
              <div className="flex gap-1">
                <code className="min-w-0 flex-1 truncate rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs">{url}</code>
                <Button onClick={() => copy(label, url)}>{copied === label ? 'Copied' : 'Copy'}</Button>
              </div>
            </div>
          ))}
          <pre className="mt-3 overflow-x-auto rounded border border-[#30363d] bg-[#0d1117] p-2 text-xs">git clone {httpsUrl}</pre>
          <a className="mt-2 inline-block text-sm" href={`/api/v1/repos/${owner}/${repo}/archive/${encodeURIComponent(currentRef)}.zip`}>Download ZIP of {currentRef}</a>
          <p className="mt-2 text-xs text-[#7d8590]">Push with HTTP Basic auth: any username, password = your personal access token (create one in Settings → Developer settings).</p>
        </Card>

        <Card className="mt-4 p-4">
          <h2 className="text-sm font-semibold">Releases</h2>
          <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`} className="text-sm">View releases</a>
          <h2 className="mt-4 text-sm font-semibold">Latest commit</h2>
          {latest ? (
            <p className="mt-1 text-xs text-[#7d8590]">
              <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${latest.sha}`}>{latest.sha.slice(0, 7)}</a> — {latest.message}
              <br />{latest.author_name ?? latest.author ?? ''} · {timeAgo(latest.date ?? latest.committed_at)}
            </p>
          ) : <p className="mt-1 text-xs text-[#7d8590]">No commits yet.</p>}
        </Card>
      </div>
    </div>
  );
}
