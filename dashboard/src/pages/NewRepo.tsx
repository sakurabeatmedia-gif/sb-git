import { useState } from 'react';
import { api, getStoredUser } from '../lib/api';
import { navigate } from '../lib/router';
import { Button, Card, Input, PageTitle, Textarea } from '../components/ui';

const GITIGNORES = ['', 'Node', 'Python', 'Go', 'Rust', 'Java', 'Unity'];
const LICENSES = ['', 'MIT', 'Apache-2.0', 'GPL-3.0', 'BSD-3-Clause', 'Unlicense'];

export default function NewRepo() {
  const user = getStoredUser();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [initReadme, setInitReadme] = useState(false);
  const [gitignore, setGitignore] = useState('');
  const [license, setLicense] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const isImport = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('import') === '1';

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (isImport) {
        const r = await api<{ repo: { name: string } }>('/api/v1/repos/import', {
          body: { url: importUrl, name },
        });
        navigate(`#/${encodeURIComponent(user?.username ?? '')}/${encodeURIComponent(r.repo?.name ?? name)}`);
      } else {
        const r = await api<{ repo: { name: string } }>('/api/v1/repos', {
          body: { name, description, visibility, init_readme: initReadme, gitignore, license },
        });
        navigate(`#/${encodeURIComponent(user?.username ?? '')}/${encodeURIComponent(r.repo?.name ?? name)}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl">
      <PageTitle title={isImport ? 'Import a repository' : 'Create a new repository'} subtitle={isImport ? 'Clone a public repository URL into a new SB Git repository.' : 'A repository contains all project files, including the revision history.'} />
      <Card className="p-5">
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-[#7d8590]">
            Owner: <span className="font-semibold text-[#e6edf3]">{user?.username ?? ''}</span>
          </p>
          <label className="block text-sm">
            <span className="mb-1 block">Repository name *</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} required placeholder="my-project" />
            <span className="mt-1 block text-xs text-[#7d8590]">Any name works — letters, numbers, spaces, . _ - (for example “Drama China” or “123”).</span>
          </label>
          {isImport ? (
            <label className="block text-sm">
              <span className="mb-1 block">Source repository URL *</span>
              <Input value={importUrl} onChange={(e) => setImportUrl(e.target.value)} required placeholder="https://github.com/owner/repo.git" />
              <span className="mt-1 block text-xs text-[#7d8590]">Public URLs only. For a private source, include a token in the URL — it is never logged.</span>
            </label>
          ) : (
            <>
              <label className="block text-sm">
                <span className="mb-1 block">Description</span>
                <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
              </label>
              <fieldset className="text-sm">
                <legend className="mb-1">Visibility</legend>
                <label className="mr-4"><input type="radio" checked={visibility === 'public'} onChange={() => setVisibility('public')} /> Public</label>
                <label><input type="radio" checked={visibility === 'private'} onChange={() => setVisibility('private')} /> Private</label>
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={initReadme} onChange={(e) => setInitReadme(e.target.checked)} /> Add a README file
              </label>
              <div className="grid grid-cols-2 gap-4">
                <label className="block text-sm">
                  <span className="mb-1 block">.gitignore template</span>
                  <select value={gitignore} onChange={(e) => setGitignore(e.target.value)} className="w-full rounded-md border border-[#30363d] bg-[#21262d] px-2 py-2 text-sm">
                    {GITIGNORES.map((g) => <option key={g} value={g}>{g || 'None'}</option>)}
                  </select>
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block">License</span>
                  <select value={license} onChange={(e) => setLicense(e.target.value)} className="w-full rounded-md border border-[#30363d] bg-[#21262d] px-2 py-2 text-sm">
                    {LICENSES.map((l) => <option key={l} value={l}>{l || 'None'}</option>)}
                  </select>
                </label>
              </div>
            </>
          )}
          {error && <p className="text-sm text-[#f85149]">{error}</p>}
          <Button type="submit" variant="success" disabled={busy}>{busy ? 'Please wait…' : isImport ? 'Begin import' : 'Create repository'}</Button>
        </form>
      </Card>
    </div>
  );
}
