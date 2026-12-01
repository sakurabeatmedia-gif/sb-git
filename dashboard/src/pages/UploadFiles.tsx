import { useRef, useState } from 'react';
import { api, getToken } from '../lib/api';
import { navigate } from '../lib/router';
import { Button, Card, Input, PageTitle } from '../components/ui';

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** GitHub-style "Upload files": pick or drag in many files, commit them in one commit. */
export default function UploadFiles({ owner, repo, ref, path }: { owner: string; repo: string; ref: string; path: string }) {
  const signedIn = getToken() !== null;
  const [files, setFiles] = useState<File[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const dir = (path || '').replace(/^\/+/, '').replace(/\/+$/, '');
  const totalBytes = files.reduce((n, f) => n + f.size, 0);

  function addFiles(list: FileList | File[]) {
    const incoming = Array.from(list).filter((f) => f.name);
    if (!incoming.length) return;
    setFiles((prev) => {
      // Same-name picks replace the earlier one (browsers only send basenames).
      const merged = prev.filter((f) => !incoming.some((g) => g.name === f.name));
      return [...merged, ...incoming];
    });
  }

  function removeFile(name: string) {
    setFiles((prev) => prev.filter((f) => f.name !== name));
  }

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (!files.length) { setError('Choose at least one file to upload.'); return; }
    setBusy(true);
    try {
      const fd = new FormData();
      for (const f of files) fd.append('files', f);
      fd.append('message', message || (files.length === 1 ? `Add ${files[0].name} via web` : `Upload ${files.length} files via web`));
      fd.append('branch', ref);
      fd.append('dir', dir);
      await api(`/api/v1/repos/${owner}/${repo}/git/files/upload`, { method: 'POST', body: fd, form: true });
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
        title="Upload files"
        subtitle={`${owner}/${repo} @ ${ref}${dir ? ` — ${dir}/` : ''}`}
        actions={<a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`}>Back to repo</a>}
      />
      {!signedIn && (
        <p className="mb-3 rounded-md border border-[#f85149] bg-[#f85149]/10 p-3 text-sm text-[#ffa198]">
          Sign in to upload files to this repository.
        </p>
      )}
      <form onSubmit={upload}>
        <Card className="p-5">
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); }}
            onClick={() => inputRef.current?.click()}
            className={`cursor-pointer rounded-md border-2 border-dashed p-8 text-center text-sm ${dragOver ? 'border-[#58a6ff] bg-[#58a6ff]/10' : 'border-[#30363d] text-[#7d8590]'}`}
          >
            <p className="font-semibold text-[#e6edf3]">Drag files here, or click to choose files</p>
            <p className="mt-1 text-xs">Multiple files at once · max 100 files, 50 MB total · files land in {dir ? <code>{dir}/</code> : 'the repository root'}</p>
            <input
              ref={inputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }}
            />
          </div>

          {files.length > 0 && (
            <ul className="mt-4 divide-y divide-[#21262d]">
              {files.map((f) => (
                <li key={f.name} className="flex items-center gap-2 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate">{f.name}</span>
                  <span className="shrink-0 text-xs text-[#7d8590]">{formatSize(f.size)}</span>
                  <Button type="button" onClick={() => removeFile(f.name)}>Remove</Button>
                </li>
              ))}
            </ul>
          )}
          {files.length > 0 && (
            <p className="mt-2 text-xs text-[#7d8590]">{files.length} file{files.length === 1 ? '' : 's'} · {formatSize(totalBytes)} total</p>
          )}

          <div className="mt-4">
            <label className="mb-1 block text-sm font-semibold" htmlFor="upload-message">Commit message</label>
            <Input
              id="upload-message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={files.length === 1 ? `Add ${files[0]?.name ?? 'file'} via web` : 'Upload files via web'}
            />
          </div>
          <p className="mt-2 text-xs text-[#7d8590]">
            Branch: <code>{ref}</code> · Target folder: <code>{dir || '(repository root)'}</code> · All files commit together in one commit.
          </p>
          {error && <p className="mt-3 text-sm text-[#f85149]">{error}</p>}
          <div className="mt-4 flex gap-2">
            <Button type="submit" disabled={busy || !signedIn || files.length === 0}>
              {busy ? 'Uploading…' : `Upload ${files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : 'files'}`}
            </Button>
            <Button type="button" onClick={() => navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)}>Cancel</Button>
          </div>
        </Card>
      </form>
    </div>
  );
}
