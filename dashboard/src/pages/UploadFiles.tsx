import { useRef, useState } from 'react';
import { API_URL, getToken } from '../lib/api';
import { filesFromDrop, isValidRelPath, stripTopFolder } from '../lib/folderDrop';
import { navigate } from '../lib/router';
import { Button, Card, Input, PageTitle } from '../components/ui';

const MAX_FILES = 100;
const MAX_BYTES = 50 * 1024 * 1024;

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** Satu file yang akan diunggah, beserta path relatifnya di dalam repo. */
type UploadEntry = {
  file: File;
  /** Path relatif terhadap folder target, mis. `src/app.js` (bukan basename saja). */
  relPath: string;
  status: 'queued' | 'uploading' | 'done' | 'error';
  error?: string;
};

/** GitHub-style "Upload files": pick/drag files OR a whole folder, one commit. */
export default function UploadFiles({ owner, repo, ref, path, highlightFolder }: { owner: string; repo: string; ref: string; path: string; highlightFolder?: boolean }) {
  const signedIn = getToken() !== null;
  const [entries, setEntries] = useState<UploadEntry[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  // Pick yang menimpa path yang sudah ada di daftar: ditahan dulu untuk
  // konfirmasi (daftar bentrok + Timpa / Batal) — dulu langsung menimpa
  // diam-diam (last wins). Batal = seluruh pilihan ini dibuang, daftar
  // lama tidak berubah.
  const [pendingOverwrite, setPendingOverwrite] = useState<{
    picked: Array<{ file: File; relPath: string }>;
    conflicts: string[];
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const dir = (path || '').replace(/^\/+/, '').replace(/\/+$/, '');
  const queued = entries.filter((e) => e.status === 'queued');
  const totalBytes = queued.reduce((n, e) => n + e.file.size, 0);

  function addPicked(picked: Array<{ file: File; relPath: string }>) {
    if (!picked.length) return;
    // Pick ulang path yang sama menimpa diam-diam (last wins) — tahan
    // dulu dan minta konfirmasi. Sementara konfirmasi terbuka, pilihan
    // baru diabaikan supaya tidak ada pick yang hilang diam-diam.
    if (pendingOverwrite) {
      setError('Selesaikan dulu konfirmasi timpa file di atas sebelum memilih file lain.');
      return;
    }
    const conflicts = [...new Set(
      picked.map((p) => p.relPath).filter((relPath) => entries.some((e) => e.relPath === relPath)),
    )];
    if (conflicts.length > 0) {
      setPendingOverwrite({ picked, conflicts });
      return;
    }
    applyPicked(picked);
  }

  function applyPicked(picked: Array<{ file: File; relPath: string }>) {
    setEntries((prev) => {
      const merged = [...prev];
      // Deduplikasi memakai PATH LENGKAP (dulu basename saja — dua file
      // bernama sama dari folder berbeda saling menimpa).
      for (const p of picked) {
        const idx = merged.findIndex((e) => e.relPath === p.relPath);
        const entry: UploadEntry = !isValidRelPath(p.relPath)
          ? { file: p.file, relPath: p.relPath, status: 'error', error: 'Path tidak valid — ditolak.' }
          : { file: p.file, relPath: p.relPath, status: 'queued' };
        if (idx >= 0) merged[idx] = entry;
        else merged.push(entry);
      }
      // Batas jujur (sama dengan backend): maks 100 file, 50 MB total.
      // File yang melewati batas tetap tampil di daftar dengan error
      // per-file — bukan hilang diam-diam — dan tidak ikut diunggah.
      let count = 0;
      let bytes = 0;
      for (const e of merged) {
        if (e.status !== 'queued') continue;
        count += 1;
        bytes += e.file.size;
        if (count > MAX_FILES) {
          e.status = 'error';
          e.error = `Melebihi batas ${MAX_FILES} file per upload — pisah jadi beberapa upload.`;
        } else if (bytes > MAX_BYTES) {
          e.status = 'error';
          e.error = 'Melebihi batas total 50 MB per upload — pisah jadi beberapa upload.';
        }
      }
      return [...merged];
    });
  }

  function removeEntry(relPath: string) {
    setEntries((prev) => prev.filter((e) => e.relPath !== relPath));
  }

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const toUpload = entries.filter((en) => en.status === 'queued');
    if (!toUpload.length) { setError('Choose at least one valid file to upload.'); return; }
    setBusy(true);
    setProgress({ loaded: 0, total: totalBytes });
    setEntries((prev) => prev.map((en) => (en.status === 'queued' ? { ...en, status: 'uploading' } : en)));
    try {
      const fd = new FormData();
      // Nama file multipart membawa PATH RELATIF (argumen ke-3) — backend
      // menyimpannya apa adanya sesudah validasi, bukan basename.
      for (const en of toUpload) fd.append('files', en.file, en.relPath);
      fd.append('message', message || (toUpload.length === 1 ? `Add ${toUpload[0].relPath} via web` : `Upload ${toUpload.length} files via web`));
      fd.append('branch', ref);
      fd.append('dir', dir);
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_URL}/api/v1/repos/${owner}/${repo}/git/files/upload`);
        const token = getToken();
        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) setProgress({ loaded: ev.loaded, total: ev.total });
        };
        xhr.onload = () => {
          let body: { error?: string } = {};
          try { body = JSON.parse(xhr.responseText); } catch { /* abaikan */ }
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else reject(new Error(body.error || `Request failed (${xhr.status})`));
        };
        xhr.onerror = () => reject(new Error('Network error — is the backend running?'));
        xhr.send(fd);
      });
      navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      // Error per file: bila server menyebut satu path spesifik
      // (`Invalid filename: X` / `Duplicate file in upload: X`), tandai
      // file itu; file lain kembali ke antrean — TIDAK ADA file yang
      // tersimpan karena upload gagal total (satu commit, all-or-nothing).
      const m = msg.match(/(?:Invalid filename|Duplicate file in upload):\s*(.+)$/);
      const badTarget = m ? m[1].trim() : null;
      setEntries((prev) =>
        prev.map((en) => {
          if (en.status !== 'uploading') return en;
          const target = dir ? `${dir}/${en.relPath}` : en.relPath;
          if (badTarget && (target === badTarget || en.relPath === badTarget)) {
            return { ...en, status: 'error', error: msg };
          }
          return { ...en, status: 'queued' };
        }),
      );
      setProgress(null);
    } finally {
      setBusy(false);
    }
  }

  const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 0;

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
            onDrop={async (e) => {
              e.preventDefault();
              setDragOver(false);
              try {
                addPicked(await filesFromDrop(e.dataTransfer));
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }}
            className={`rounded-md border-2 border-dashed p-8 text-center text-sm ${dragOver ? 'border-[#58a6ff] bg-[#58a6ff]/10' : 'border-[#30363d] text-[#7d8590]'} ${highlightFolder ? 'border-[#58a6ff]' : ''}`}
          >
            <p className="font-semibold text-[#e6edf3]">Drag files or a folder here, or choose files / a folder</p>
            <p className="mt-1 text-xs">
              Upload folder keeps the structure inside the folder (the folder&rsquo;s own name is not added) ·
              max {MAX_FILES} files, 50 MB total per upload · files land in {dir ? <code>{dir}/</code> : 'the repository root'}
            </p>
            <p className="mt-1 text-xs">
              SB Git caps the whole upload at 50 MB total — stricter than GitHub web upload (100 files, 25 MB
              per file, no total cap): a folder whose files add up to more than 50 MB must be split into
              several uploads, or pushed via git CLI. Raising the cap is a server-capacity decision, not
              taken here.
            </p>
            <p className="mt-1 text-xs">On a phone, drag-and-drop is not available — use the buttons below.</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button type="button" onClick={() => inputRef.current?.click()}>Choose files</Button>
              <Button type="button" onClick={() => folderInputRef.current?.click()}>Choose folder</Button>
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => { if (e.target.files) addPicked(Array.from(e.target.files).map((f) => ({ file: f, relPath: f.name }))); e.target.value = ''; }}
            />
            <input
              ref={(el) => {
                folderInputRef.current = el;
                // `webkitdirectory` tidak ada di tipe React — setel langsung di DOM.
                if (el) el.setAttribute('webkitdirectory', '');
              }}
              type="file"
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  addPicked(
                    Array.from(e.target.files)
                      .filter((f) => f.webkitRelativePath)
                      .map((f) => ({ file: f, relPath: stripTopFolder(f.webkitRelativePath) })),
                  );
                }
                e.target.value = '';
              }}
            />
          </div>

          {pendingOverwrite && (
            <div className="mt-4 rounded-md border border-[#d29922] bg-[#d29922]/10 p-3 text-sm" role="alert">
              <p className="font-semibold text-[#e3b341]">
                {pendingOverwrite.conflicts.length} file{pendingOverwrite.conflicts.length === 1 ? '' : 's'} already in the upload list — picking again will replace the old file:
              </p>
              <ul className="mt-2 max-h-40 list-disc overflow-y-auto pl-5 text-[#e6edf3]">
                {pendingOverwrite.conflicts.map((relPath) => (
                  <li key={relPath} className="truncate" title={relPath}>{relPath}</li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-[#7d8590]">
                The old file is replaced by the new one; other files in this pick are still added. Cancel discards this whole pick — the existing list is unchanged.
              </p>
              <div className="mt-3 flex gap-2">
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => { const p = pendingOverwrite.picked; setPendingOverwrite(null); applyPicked(p); }}
                >
                  Replace {pendingOverwrite.conflicts.length} file{pendingOverwrite.conflicts.length === 1 ? '' : 's'}
                </Button>
                <Button type="button" onClick={() => setPendingOverwrite(null)}>Cancel</Button>
              </div>
            </div>
          )}

          {entries.length > 0 && (
            <ul className="mt-4 divide-y divide-[#21262d]">
              {entries.map((en) => (
                <li key={en.relPath} className="flex items-center gap-2 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate" title={en.relPath}>{en.relPath}</span>
                  <span className="shrink-0 text-xs text-[#7d8590]">{formatSize(en.file.size)}</span>
                  {en.status === 'uploading' && <span className="shrink-0 text-xs text-[#58a6ff]">Uploading…</span>}
                  {en.status === 'done' && <span className="shrink-0 text-xs text-[#3fb950]">Done</span>}
                  {en.status === 'error' && <span className="shrink-0 text-xs text-[#f85149]" title={en.error}>{en.error || 'Error'}</span>}
                  {en.status !== 'uploading' && <Button type="button" onClick={() => removeEntry(en.relPath)}>Remove</Button>}
                </li>
              ))}
            </ul>
          )}
          {entries.length > 0 && (
            <p className="mt-2 text-xs text-[#7d8590]">
              {queued.length} file{queued.length === 1 ? '' : 's'} to upload · {formatSize(totalBytes)} total
              {entries.length - queued.length > 0 && ` · ${entries.length - queued.length} file${entries.length - queued.length === 1 ? '' : 's'} blocked (see error per file above)`}
            </p>
          )}
          {busy && progress && (
            <div className="mt-4">
              <div className="h-2 overflow-hidden rounded bg-[#21262d]">
                <div className="h-full bg-[#58a6ff] transition-all" style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-1 text-xs text-[#7d8590]">Uploading… {pct}% ({formatSize(progress.loaded)} / {formatSize(progress.total)})</p>
            </div>
          )}

          <div className="mt-4">
            <label className="mb-1 block text-sm font-semibold" htmlFor="upload-message">Commit message</label>
            <Input
              id="upload-message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={queued.length === 1 ? `Add ${queued[0]?.relPath ?? 'file'} via web` : 'Upload files via web'}
            />
          </div>
          <p className="mt-2 text-xs text-[#7d8590]">
            Branch: <code>{ref}</code> · Target folder: <code>{dir || '(repository root)'}</code> · All files commit together in one commit.
          </p>
          {error && <p className="mt-3 text-sm text-[#f85149]">{error}</p>}
          <div className="mt-4 flex gap-2">
            <Button type="submit" disabled={busy || !signedIn || queued.length === 0}>
              {busy ? 'Uploading…' : `Upload ${queued.length ? `${queued.length} file${queued.length === 1 ? '' : 's'}` : 'files'}`}
            </Button>
            <Button type="button" onClick={() => navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)}>Cancel</Button>
          </div>
        </Card>
      </form>
    </div>
  );
}
