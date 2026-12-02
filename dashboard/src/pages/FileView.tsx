import { useState } from 'react';
import { api, apiText, canWriteRole, getStoredUser, repoViewerRole } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, ErrorBox, Input, Loading, Markdown, PageTitle, Textarea } from '../components/ui';
import { navigate } from '../lib/router';

/** Validasi nama file baru: tidak kosong, tidak keluar dari repo. */
function cleanFilePath(raw: string): string | null {
  const p = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!p) return null;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return null;
  return p;
}

export default function FileView({ owner, repo, ref, path, mode }: { owner: string; repo: string; ref: string; path: string; mode: 'view' | 'new' | 'edit' | 'delete' }) {
  const [content, setContent] = useState('');
  const [message, setMessage] = useState('');
  const [branch, setBranch] = useState(ref);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Ronde 5 (P0): di mode `new` nama file HARUS bisa diketik pengguna
  // (termasuk path dengan subdirektori, mis. `src/index.js`). Sebelumnya
  // input ini `disabled` dan path dari root dikirim kosong → 400.
  const [filePath, setFilePath] = useState(path);

  const blob = useApi(
    () => apiText(`/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`),
    [ref, path],
  );
  const blame = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/blame?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`),
    [ref, path],
  );
  const history = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/git/commits?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}&limit=10`),
    [ref, path],
  );
  // Ronde 5 (P2): tombol Edit/Delete hanya untuk yang punya hak tulis.
  const detail = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}`),
    [owner, repo],
  );
  const canWrite = canWriteRole(repoViewerRole(detail.data, owner, getStoredUser()));

  if (mode !== 'view' && !loaded && blob.data !== null && !blob.loading) {
    setContent(blob.data ?? '');
    setLoaded(true);
  }
  if (mode === 'new' && !loaded) { setContent(''); setLoaded(true); }

  const isNew = mode === 'new';
  // Di mode new, judul + deteksi Markdown mengikuti nama yang diketik.
  const displayPath = isNew ? filePath : path;
  const isMd = displayPath.toLowerCase().endsWith('.md');

  async function save(e: React.FormEvent, del = false) {
    e.preventDefault();
    setError('');
    const target = isNew ? cleanFilePath(filePath) : path;
    if (isNew && !target) {
      setError('Invalid file path: enter a file name, e.g. index.html or src/index.js (no "..", no leading "/").');
      return;
    }
    setBusy(true);
    try {
      await api(`/api/v1/repos/${owner}/${repo}/git/files`, {
        body: {
          path: target, content: del ? '' : content,
          message: message || (del ? `Delete ${path}` : isNew ? `Create ${target}` : `Update ${path}`),
          branch, mode: del ? 'delete' : isNew ? 'create' : 'update',
        },
      });
      setNotice('Committed.');
      navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <PageTitle
        title={displayPath}
        subtitle={`${owner}/${repo} @ ${ref}`}
        actions={<a href={`#/search?q=${encodeURIComponent(`repo:${owner}/${repo}`)}`}>Back to repo</a>}
      />
      {mode === 'view' && (
        <>
          {canWrite && (
            <div className="mb-3 flex gap-2">
              <Button onClick={() => { window.location.hash = `#/${owner}/${repo}/file/edit/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`; }}>Edit</Button>
              <Button onClick={() => { window.location.hash = `#/${owner}/${repo}/file/delete/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`; }} variant="danger">Delete</Button>
              <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={`/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`} target="_blank" rel="noreferrer">Raw</a>
            </div>
          )}
          {!canWrite && (
            <div className="mb-3">
              <a className="inline-flex items-center rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3]" href={`/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(ref)}/${path.split('/').map(encodeURIComponent).join('/')}`} target="_blank" rel="noreferrer">Raw</a>
            </div>
          )}
          {blob.loading && <Loading />}
          {blob.error && <ErrorBox err={blob.error} onRetry={blob.reload} />}
          {blob.data !== null && !blob.loading && !blob.error && (
            <Card className="overflow-x-auto p-4">
              {isMd ? (
                <Markdown source={blob.data} />
              ) : (
                <pre className="whitespace-pre-wrap break-words text-xs leading-relaxed">{blob.data}</pre>
              )}
            </Card>
          )}
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Card className="p-4">
              <h3 className="mb-2 text-sm font-semibold">Blame</h3>
              {blame.loading && <Loading />}
              {blame.error && <p className="text-sm text-[#7d8590]">Blame unavailable: {blame.error instanceof Error ? blame.error.message : String(blame.error)}</p>}
              {blame.data && <pre className="whitespace-pre-wrap text-xs text-[#7d8590]">{JSON.stringify(blame.data, null, 2).slice(0, 2000)}</pre>}
            </Card>
            <Card className="p-4">
              <h3 className="mb-2 text-sm font-semibold">History</h3>
              {history.loading && <Loading />}
              {history.error && <p className="text-sm text-[#7d8590]">History unavailable.</p>}
              {history.data && <pre className="whitespace-pre-wrap text-xs text-[#7d8590]">{JSON.stringify(history.data, null, 2).slice(0, 2000)}</pre>}
            </Card>
          </div>
        </>
      )}
      {mode !== 'view' && (
        <Card className="p-5">
          <form onSubmit={(e) => save(e, mode === 'delete')} className="space-y-4">
            {mode === 'delete' ? (
              <p className="text-sm">Delete <code>{path}</code> from branch <code>{branch}</code>? This creates a real commit.</p>
            ) : (
              <>
                <label className="block text-sm">
                  <span className="mb-1 block">File path</span>
                  {isNew ? (
                    <>
                      <Input value={filePath} onChange={(e) => setFilePath(e.target.value)} placeholder="index.html or src/index.js" />
                      <span className="mt-1 block text-xs text-[#7d8590]">Type the file name — subdirectories are allowed (e.g. src/index.js). The file is created on branch {branch}.</span>
                    </>
                  ) : (
                    <Input value={path} disabled />
                  )}
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block">Content</span>
                  <Textarea value={content} onChange={(e) => setContent(e.target.value)} rows={18} className="font-mono text-xs" />
                </label>
              </>
            )}
            <label className="block text-sm">
              <span className="mb-1 block">Commit message</span>
              <Input value={message} onChange={(e) => setMessage(e.target.value)} placeholder={mode === 'delete' ? `Delete ${path}` : isNew ? `Create ${displayPath}` : `Update ${path}`} />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block">Branch</span>
              <Input value={branch} onChange={(e) => setBranch(e.target.value)} />
            </label>
            {error && <p className="text-sm text-[#f85149]">{error}</p>}
            {notice && <p className="text-sm text-[#3fb950]">{notice}</p>}
            <Button type="submit" variant={mode === 'delete' ? 'danger' : 'success'} disabled={busy}>
              {busy ? 'Committing…' : mode === 'delete' ? 'Delete file' : 'Commit changes'}
            </Button>
          </form>
        </Card>
      )}
      {mode === 'view' && isMd && blob.data && (
        <p className="mt-2 text-xs text-[#7d8590]">Rendered as Markdown.</p>
      )}
    </div>
  );
}
