import { useEffect, useState } from 'react';
import { api, apiText, canAdminRole, canWriteRole, commitDate, getStoredUser, goLogin, listOf, repoViewerRole, starCount, forkCount, unwrapRepo, type Commit, type Contributor, type Release, type Repo, type TreeEntry } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, Empty, ErrorBox, Loading, Markdown, Select, timeAgo } from '../components/ui';
import { VerifiedBadge, type VerificationInfo } from '../components/VerifiedBadge';
import ArchivedBanner from '../components/ArchivedBanner';

/** Warna bar bahasa ala GitHub (yang umum saja; sisanya abu-abu). */
const LANG_COLORS: Record<string, string> = {
  TypeScript: '#3178c6', JavaScript: '#f1e05a', Python: '#3572a5', HTML: '#e34c26',
  CSS: '#563d7c', SCSS: '#c6538c', Go: '#00add8', Rust: '#dea584', Java: '#b07219',
  Kotlin: '#a97bff', 'C#': '#178600', 'C++': '#f34b7d', C: '#555555', PHP: '#4f5d95',
  Swift: '#f05138', Shell: '#89e051', SQL: '#e38c00', Ruby: '#701516', Dart: '#00b4ab',
  Vue: '#41b883', Svelte: '#ff3e00', Lua: '#000080', Markdown: '#083fa1', JSON: '#292929',
  YAML: '#cb171e', XML: '#0060ac', Perl: '#0298c3', Elixir: '#6e4a7e', Haskell: '#5e5086',
};

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** Bahasa dari field `languages` repo: {Name: count} atau [{name, percent}]. */
function languageRows(r: Repo): { name: string; percent: number }[] {
  const langs = r.languages;
  if (Array.isArray(langs)) return langs.map((l) => ({ name: l.name, percent: l.percent })).sort((a, b) => b.percent - a.percent);
  if (langs && typeof langs === 'object') {
    const entries = Object.entries(langs as Record<string, number>);
    const total = entries.reduce((n, [, c]) => n + c, 0);
    if (!total) return [];
    return entries
      .map(([name, count]) => ({ name, percent: (count / total) * 100 }))
      .sort((a, b) => b.percent - a.percent);
  }
  return [];
}

export default function RepoCode({ owner, repo, canAdminProbe }: { owner: string; repo: string; canAdminProbe?: boolean }) {
  const me = getStoredUser();
  const [ref, setRef] = useState('');
  const [path, setPath] = useState('');
  const [copied, setCopied] = useState('');
  const [starred, setStarred] = useState(false);
  const [watching, setWatching] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [forkMsg, setForkMsg] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [codeTab, setCodeTab] = useState<'https' | 'ssh' | 'cli'>('https');
  const [goOpen, setGoOpen] = useState(false);
  const [goQuery, setGoQuery] = useState('');
  const [goEntries, setGoEntries] = useState<TreeEntry[] | null>(null);
  const [goLoading, setGoLoading] = useState(false);

  // Detail repo terbungkus { repo: {...} } — unwrap dulu (lihat api.ts).
  const detail = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}`));
  const branches = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/branches`));
  const tags = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/tags`));
  const releases = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/releases`));
  const contributors = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/contributors`));
  // Info transport SSH (ronde 6, G-1): port + fingerprint host key,
  // supaya URL SSH yang ditampilkan benar di server ini (port 22 →
  // bentuk scp-like ala GitHub, port lain → bentuk ssh://).
  const sshInfo = useApi(() => api<Record<string, unknown>>('/api/v1/ssh/info'), []);
  const r = unwrapRepo(detail.data);
  const role = repoViewerRole(detail.data, owner, me);
  const canWrite = canWriteRole(role);
  // canAdminProbe: hasil probe Admin-only dari RepoPage (App.tsx) —
  // viewer_role "member"/"collaborator" bisa menyembunyikan Admin
  // eksplisit; tanpa prop ini link "Edit About" ke Settings hilang
  // untuk mereka walau tab Settings tampil.
  const canAdmin = canAdminRole(role) || canAdminProbe === true;
  const tree = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/tree?ref=${encodeURIComponent(ref || r?.default_branch || 'main')}&path=${encodeURIComponent(path)}`),
    [ref, path, r?.default_branch],
  );
  const commits = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits?ref=${encodeURIComponent(ref || r?.default_branch || 'main')}&limit=5`),
    [ref, r?.default_branch],
  );
  const readme = useApi(
    () => apiText(`/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(ref || r?.default_branch || 'main')}/README.md`).catch(() => ''),
    [ref, r?.default_branch],
  );

  const branchList = listOf<{ name: string }>(branches.data).map((b) => b.name);
  const tagList = listOf<{ name: string }>(tags.data);
  const releaseList = listOf<Release>(releases.data);
  const contributorList = listOf<Contributor>(contributors.data);

  // Status star/watch/pin milik viewer ikut payload detail; sinkronkan
  // saat payload masuk supaya tombol tidak berbohong ("Star" padahal
  // sudah di-star).
  useEffect(() => {
    const rr = unwrapRepo(detail.data);
    if (typeof rr?.pinned === 'boolean') setPinned(rr.pinned);
    if (typeof rr?.starred === 'boolean') setStarred(rr.starred);
    if (typeof rr?.watched === 'boolean') setWatching(rr.watched);
  }, [detail.data]);
  const currentRef = ref || r?.default_branch || 'main';
  const entries = listOf<TreeEntry>(tree.data);
  const commitList = listOf<Commit>(commits.data);
  const latest = commitList[0];
  // Badge "Verified" (T-8) untuk commit terbaru — fetch tunggal, hanya
  // bila ada commit; tanpa tanda tangan komponen tidak merender apa pun.
  const latestVer = useApi(
    () => latest
      ? api<VerificationInfo>(`/api/v1/repos/${owner}/${repo}/git/commits/${latest.sha}/verification`)
      : Promise.resolve(null),
    [latest?.sha],
  );
  // Ronde 5: total commit dari backend (rev-list --count) — sebelumnya
  // halaman menampilkan jumlah hasil fetch (maks 5).
  const totalCommits = typeof (commits.data as { total?: unknown } | null)?.total === 'number'
    ? (commits.data as { total: number }).total
    : commitList.length;
  const base = window.location.origin;
  const hostname = window.location.hostname;
  const httpsUrl = `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
  const sshEnabled = sshInfo.data?.enabled === true;
  const sshPort = typeof sshInfo.data?.port === 'number' ? (sshInfo.data.port as number) : null;
  const sshFingerprint = typeof sshInfo.data?.host_key_fingerprint === 'string' ? (sshInfo.data.host_key_fingerprint as string) : '';
  // Alamat publik SSH (Railway TCP Proxy): bila terisi, klien harus
  // memakai host+port proxy itu — hostname halaman + port internal
  // (git.sbmedia.my.id:2222) TIDAK bisa dijangkau. Bila kosong,
  // fallback ke hostname halaman + port internal (perilaku lokal).
  const sshPublicHost = typeof sshInfo.data?.public_host === 'string' && sshInfo.data.public_host ? (sshInfo.data.public_host as string) : '';
  const sshPublicPort = typeof sshInfo.data?.public_port === 'number' ? (sshInfo.data.public_port as number) : null;
  const sshUrl = !sshEnabled
    ? ''
    : sshPublicHost && sshPublicPort !== null
      ? `ssh://git@${sshPublicHost}:${sshPublicPort}/${owner}/${repo}.git`
      : sshPort !== null && sshPort !== 22
        ? `ssh://git@${hostname}:${sshPort}/${owner}/${repo}.git`
        : `git@${hostname}:${owner}/${repo}.git`;
  const cliCommand = `gh repo clone ${owner}/${repo}`;
  const zipUrl = `/api/v1/repos/${owner}/${repo}/archive/${encodeURIComponent(currentRef)}.zip`;
  const langs = r ? languageRows(r) : [];
  const watchers = r?.watchers ?? r?.watchers_count ?? 0;

  const copy = async (label: string, text: string) => {
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };

  /** Buka "Go to file": muat daftar semua file sekali per ref. */
  async function openGoToFile() {
    setGoOpen(true);
    setGoQuery('');
    if (goEntries === null && !goLoading) {
      setGoLoading(true);
      try {
        const res = await api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/tree?ref=${encodeURIComponent(currentRef)}&recursive=1`);
        setGoEntries(listOf<TreeEntry>(res));
      } catch { setGoEntries([]); } finally { setGoLoading(false); }
    }
  }
  const goResults = goQuery.trim()
    ? (goEntries ?? []).filter((e) => e.path.toLowerCase().includes(goQuery.trim().toLowerCase())).slice(0, 100)
    : (goEntries ?? []).slice(0, 100);

  async function toggleStar() {
    if (!me) { goLogin(); return; }
    try {
      if (starred) await api(`/api/v1/repos/${owner}/${repo}/star`, { method: 'DELETE' });
      else await api(`/api/v1/repos/${owner}/${repo}/star`, { method: 'POST' });
      setStarred(!starred);
      detail.reload();
    } catch { /* error surfaces on reload */ }
  }
  async function toggleWatch() {
    if (!me) { goLogin(); return; }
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
    if (!me) { goLogin(); return; }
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
  // Tab SSH disembunyikan bila transport SSH mati — jangan pernah
  // menawarkan perintah `git clone git@...` yang tidak bisa jalan.
  const codeTabs = sshEnabled ? (['https', 'ssh', 'cli'] as const) : (['https', 'cli'] as const);
  const cloneCommand = codeTab === 'https' ? `git clone ${httpsUrl}` : codeTab === 'ssh' ? (sshUrl ? `git clone ${sshUrl}` : '') : cliCommand;
  const cloneNote = codeTab === 'ssh'
    ? (!sshEnabled
      ? 'SSH transport is not available on this SB Git server.'
      : sshPublicHost && sshPublicPort !== null
        ? `Clone & push with SSH via ${sshPublicHost}:${sshPublicPort} — add your SSH key in Settings → SSH keys first.`
        : sshPort !== null && sshPort !== 22
          ? `Clone & push with SSH on port ${sshPort} — add your SSH key in Settings → SSH keys first.`
          : 'Clone & push with SSH — add your SSH key in Settings → SSH keys first.')
    : codeTab === 'cli'
      ? 'Requires the GitHub CLI (gh) — it works against any git remote once configured.'
      : 'Clone & push with HTTPS + personal access token.';

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      {/* min-w-0 di kedua kolom: tanpa ini min-content grid item (mis.
          baris toolbar / kartu Clone) memaksa halaman meluber di HP. */}
      <div className="min-w-0 lg:col-span-2">
        {/* Toolbar atas ala GitHub: branch, counts, Code ▾, Go to file, Add file ▾, Star/Watch/Pin/Fork */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select value={currentRef} onChange={(e) => { setRef(e.target.value); setPath(''); setGoEntries(null); }} aria-label="Branch">
            {branchList.length === 0 && <option value={currentRef}>{currentRef}</option>}
            {branchList.map((b) => <option key={b} value={b}>{b}</option>)}
          </Select>
          <span className="text-sm text-[#7d8590]">
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`}>{branchList.length} branches</a>
            {' · '}
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tags`}>{tagList.length} tags</a>
          </span>
          <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
            <Button onClick={toggleStar}>{starred ? 'Unstar' : 'Star'} ({starCount(r)})</Button>
            <Button onClick={toggleWatch}>{watching ? 'Unwatch' : 'Watch'} ({watchers})</Button>
            {me?.username === owner && (
              <Button onClick={togglePin}>{pinned ? 'Unpin' : 'Pin'}</Button>
            )}
            <Button onClick={fork}>Fork ({forkCount(r)})</Button>
          </div>
        </div>
        {/* R-8: banner arsip + tautan "Use this template" (R-7) */}
        {r?.archived === true && (
          <ArchivedBanner owner={owner} repo={repo} isAdmin={canAdmin} />
        )}
        {r?.is_template === true && (
          <div className="mb-3">
            <a
              className="inline-block rounded-md border border-[#1f6feb] bg-[#1f6feb]/10 px-3 py-1.5 text-sm text-[#58a6ff]"
              href={`#/new?template=${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`}
            >Use this template</a>
          </div>
        )}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {/* Tombol Code ▾ hijau (ronde 5) */}
          <div className="relative">
            <Button variant="success" onClick={() => { setCodeOpen((v) => !v); setAddOpen(false); }}>Code ▾</Button>
            {codeOpen && (
              <div className="absolute left-0 z-20 mt-1 w-80 max-w-[90vw] overflow-hidden rounded-md border border-[#30363d] bg-[#161b22] shadow-lg">
                <div className="flex border-b border-[#30363d]">
                  {codeTabs.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setCodeTab(t)}
                      className={`flex-1 px-3 py-2 text-sm ${codeTab === t ? 'border-b-2 border-[#2f81f7] font-semibold text-[#e6edf3]' : 'text-[#7d8590]'}`}
                    >{t === 'https' ? 'HTTPS' : t === 'ssh' ? 'SSH' : 'GitHub CLI'}</button>
                  ))}
                </div>
                <div className="p-3">
                  <p className="mb-2 text-xs text-[#7d8590]">{cloneNote}</p>
                  {cloneCommand ? (
                    <div className="flex gap-1">
                      <code className="min-w-0 flex-1 truncate rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs">{cloneCommand}</code>
                      <Button onClick={() => copy('code', cloneCommand)}>{copied === 'code' ? 'Copied' : 'Copy'}</Button>
                    </div>
                  ) : null}
                  {codeTab === 'ssh' && sshFingerprint && (
                    <p className="mt-2 break-all text-xs text-[#7d8590]">Host key: <code>{sshFingerprint}</code></p>
                  )}
                  <a className="mt-3 inline-block rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={zipUrl}>Download ZIP of {currentRef}</a>
                </div>
              </div>
            )}
          </div>
          <Button onClick={openGoToFile}>Go to file</Button>
          {canWrite && (
            <div className="relative">
              <Button onClick={() => { setAddOpen((v) => !v); setCodeOpen(false); }}>Add file ▾</Button>
              {addOpen && (
                <div className="absolute left-0 z-20 mt-1 w-48 overflow-hidden rounded-md border border-[#30363d] bg-[#161b22] shadow-lg">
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
                  <a
                    href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/upload?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(currentRef)}&folder=1`}
                    onClick={() => setAddOpen(false)}
                    className="block px-3 py-2 text-sm text-[#e6edf3] hover:bg-[#21262d]"
                  >Upload folder</a>
                </div>
              )}
            </div>
          )}
        </div>
        {forkMsg && <p className="mb-2 text-sm text-[#7d8590]">{forkMsg}</p>}

        {/* Panel Go to file */}
        {goOpen && (
          <Card className="mb-3 p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Go to file</h3>
              <button type="button" className="text-sm text-[#7d8590]" onClick={() => setGoOpen(false)}>Close ✕</button>
            </div>
            <input
              autoFocus
              value={goQuery}
              onChange={(e) => setGoQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setGoOpen(false); }}
              placeholder="Type a file name, e.g. index.js…"
              className="w-full rounded-md border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3]"
            />
            {goLoading && <p className="mt-2 text-sm text-[#7d8590]">Loading file list…</p>}
            {!goLoading && goEntries !== null && (
              <ul className="mt-2 max-h-72 overflow-y-auto">
                {goResults.length === 0 && <li className="py-2 text-sm text-[#7d8590]">No files match “{goQuery}”.</li>}
                {goResults.map((e) => (
                  <li key={e.path} className="border-t border-[#21262d] py-1.5 first:border-t-0">
                    <a
                      href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(currentRef)}/${e.path.split('/').map(encodeURIComponent).join('/')}`}
                      className="block truncate text-sm"
                    >{e.path}</a>
                  </li>
                ))}
                {goResults.length > 0 && <li className="py-1 text-xs text-[#7d8590]">{goResults.length} file{goResults.length === 1 ? '' : 's'} shown{goQuery ? ` matching “${goQuery}”` : ''}.</li>}
              </ul>
            )}
          </Card>
        )}

        {commits.loading ? (
          <Loading />
        ) : !latest ? (
          /* Repo kosong — quick setup ala GitHub (ronde 5) */
          <Card className="p-5">
            <h2 className="mb-1 text-base font-semibold">Quick setup — if you&rsquo;ve done this kind of thing before</h2>
            <p className="mb-3 text-sm text-[#7d8590]">This repository is empty. Push code from your computer, or create the first file right here.</p>
            <p className="mb-1 text-sm font-semibold">Clone &amp; push from your computer</p>
            <pre className="overflow-x-auto rounded border border-[#30363d] bg-[#0d1117] p-3 text-xs leading-relaxed">{`echo "# ${repo}" >> README.md
git init
git add README.md
git commit -m "first commit"
git branch -M ${currentRef}
git remote add origin ${httpsUrl}
git push -u origin ${currentRef}`}</pre>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button onClick={() => copy('quick-clone', `git clone ${httpsUrl}`)}>{copied === 'quick-clone' ? 'Copied clone URL' : 'Copy clone URL'}</Button>
              {canWrite && (
                <>
                  <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#238636] px-3 py-1.5 text-sm font-semibold text-white" href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/file/new?path=&ref=${encodeURIComponent(currentRef)}`}>Create new file</a>
                  <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/upload?path=&ref=${encodeURIComponent(currentRef)}`}>Upload files</a>
                </>
              )}
              {!canWrite && <span className="self-center text-sm text-[#7d8590]">Sign in with write access to add files.</span>}
            </div>
          </Card>
        ) : (
          <Card>
            <div className="flex items-center justify-between gap-2 border-b border-[#30363d] px-4 py-2 text-sm">
              <span className="min-w-0 truncate">
                {latest ? <>{latest.author_name ?? latest.author ?? ''} — {latest.message} {latestVer.data && (
                  <VerifiedBadge
                    status={latestVer.data.status}
                    fingerprint={latestVer.data.fingerprint ?? null}
                    signer={latestVer.data.signer ?? null}
                  />
                )}</> : 'No commits yet'}
              </span>
              {latest && (
                <span className="ml-2 flex shrink-0 items-center gap-2 text-xs">
                  <span className="text-[#7d8590]">{timeAgo(commitDate(latest))}</span>
                  <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`}>{totalCommits} commits</a>
                </span>
              )}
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
                      <button type="button" className="shrink-0 text-[#58a6ff]" onClick={() => setPath(e.path)}>{e.name}/</button>
                    ) : (
                      <a className="shrink-0" href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(currentRef)}/${e.path.split('/').map(encodeURIComponent).join('/')}`}>{e.name}</a>
                    )}
                    {/* Pesan + waktu commit terakhir per baris (ronde 5) — disembunyikan di HP supaya nama tetap terbaca. */}
                    {e.last_commit && (
                      <span className="hidden min-w-0 flex-1 truncate text-xs text-[#7d8590] md:block" title={e.last_commit.message}>
                        {e.last_commit.message}
                      </span>
                    )}
                    <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-[#7d8590]">
                      {e.last_commit && <span className="hidden sm:inline">{timeAgo(e.last_commit.date)}</span>}
                      {e.size !== undefined && e.type !== 'tree' && <span>{formatSize(e.size)}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </Card>
        )}

        <div className="mt-4 flex gap-2">
          <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={`#/search?q=${encodeURIComponent(`repo:${owner}/${repo}`)}&type=code`}>Search code in this repo</a>
        </div>

        {readme.data ? (
          <Card className="mt-4 p-5">
            <h2 className="mb-2 border-b border-[#30363d] pb-2 text-base font-semibold">README.md</h2>
            <Markdown source={readme.data} />
          </Card>
        ) : null}
      </div>

      <div className="min-w-0">
        <Card className="p-4">
          <h2 className="text-sm font-semibold">About</h2>
          {r.description && <p className="mt-1 text-sm text-[#7d8590]">{r.description}</p>}
          {(r.website || r.homepage) && <a href={r.website ?? r.homepage} target="_blank" rel="noreferrer" className="mt-1 block break-all text-sm">{r.website ?? r.homepage}</a>}
          <div className="mt-2 flex flex-wrap gap-1">
            {(r.topics ?? []).map((t) => <Badge key={t}>{t}</Badge>)}
          </div>
          <p className="mt-3 text-sm text-[#7d8590]">
            {starCount(r)} stars · {forkCount(r)} forks · {watchers} watching · {r.open_issues ?? r.open_issues_count ?? 0} open issues
          </p>
          <p className="mt-1 text-sm text-[#7d8590]">Default branch: {r.default_branch ?? 'main'}</p>
          {r.license && <p className="mt-1 text-sm text-[#7d8590]">License: {r.license}</p>}
          {langs.length > 0 && (
            <div className="mt-3">
              <h3 className="text-sm font-semibold">Languages</h3>
              <div className="mt-2 flex h-2 overflow-hidden rounded-full">
                {langs.map((l) => (
                  <span key={l.name} title={`${l.name} ${l.percent.toFixed(1)}%`} style={{ width: `${l.percent}%`, backgroundColor: LANG_COLORS[l.name] ?? '#7d8590' }} />
                ))}
              </div>
              <ul className="mt-2 space-y-0.5">
                {langs.map((l) => (
                  <li key={l.name} className="flex items-center gap-2 text-xs text-[#7d8590]">
                    <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: LANG_COLORS[l.name] ?? '#7d8590' }} />
                    <span className="text-[#e6edf3]">{l.name}</span>
                    <span className="ml-auto">{l.percent.toFixed(1)}%</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {contributorList.length > 0 && (
            <div className="mt-3">
              <h3 className="text-sm font-semibold">Contributors · {contributorList.length}</h3>
              <ul className="mt-2 space-y-0.5">
                {contributorList.slice(0, 5).map((c) => (
                  <li key={c.email ?? c.name} className="flex items-center gap-2 text-xs text-[#7d8590]">
                    <span className="truncate text-[#e6edf3]">{c.name}</span>
                    <span className="ml-auto shrink-0">{c.commits} commit{c.commits === 1 ? '' : 's'}</span>
                  </li>
                ))}
              </ul>
              {contributorList.length > 5 && (
                <a className="mt-1 inline-block text-xs" href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/insights`}>See all contributors</a>
              )}
            </div>
          )}
          {canAdmin && <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings`} className="mt-2 inline-block text-sm">Edit About (description, website, topics)</a>}
        </Card>

        <Card className="mt-4 p-4">
          <h2 className="text-sm font-semibold">Clone</h2>
          <p className="mt-1 text-xs text-[#7d8590]">HTTPS — clone &amp; push memakai HTTPS + personal access token. SSH — memakai SSH key dari Settings → SSH keys.</p>
          <div className="mt-2">
            <p className="text-xs text-[#7d8590]">HTTPS</p>
            <div className="flex gap-1">
              <code className="min-w-0 flex-1 truncate rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs">{httpsUrl}</code>
              <Button onClick={() => copy('HTTPS', httpsUrl)}>{copied === 'HTTPS' ? 'Copied' : 'Copy'}</Button>
            </div>
          </div>
          {sshEnabled && (
            <div className="mt-2">
              <p className="text-xs text-[#7d8590]">SSH</p>
              <div className="flex gap-1">
                <code className="min-w-0 flex-1 truncate rounded border border-[#30363d] bg-[#0d1117] px-2 py-1 text-xs">{sshUrl}</code>
                <Button onClick={() => copy('SSH', sshUrl)}>{copied === 'SSH' ? 'Copied' : 'Copy'}</Button>
              </div>
            </div>
          )}
          <pre className="mt-3 overflow-x-auto rounded border border-[#30363d] bg-[#0d1117] p-2 text-xs">git clone {httpsUrl}</pre>
          <a className="mt-2 inline-block text-sm" href={zipUrl}>Download ZIP of {currentRef}</a>
          <p className="mt-2 text-xs text-[#7d8590]">Push with HTTP Basic auth: any username, password = your personal access token (create one in Settings → Developer settings).</p>
        </Card>

        <Card className="mt-4 p-4">
          <h2 className="text-sm font-semibold">Releases {releaseList.length > 0 ? `(${releaseList.length})` : ''}</h2>
          {releases.loading && <Loading />}
          {!releases.loading && releaseList.length === 0 && <p className="mt-1 text-sm text-[#7d8590]">No releases yet.</p>}
          {releaseList.length > 0 && (
            <ul className="mt-2 space-y-2">
              {releaseList.slice(0, 3).map((rel) => (
                <li key={String(rel.id)} className="text-sm">
                  <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`}>{rel.name ?? rel.tag_name}</a>
                  <span className="ml-1 text-xs text-[#7d8590]">{rel.tag_name}{rel.prerelease ? ' · Pre-release' : ''}{rel.draft ? ' · Draft' : ''} · {timeAgo(rel.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
          <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`} className="mt-2 inline-block text-sm">View all releases</a>
          <h2 className="mt-4 text-sm font-semibold">Latest commit</h2>
          {latest ? (
            <p className="mt-1 text-xs text-[#7d8590]">
              <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${latest.sha}`}>{latest.sha.slice(0, 7)}</a> — {latest.message}
              <br />{latest.author_name ?? latest.author ?? ''} · {timeAgo(commitDate(latest))}
            </p>
          ) : <p className="mt-1 text-xs text-[#7d8590]">No commits yet.</p>}
        </Card>
      </div>
    </div>
  );
}
