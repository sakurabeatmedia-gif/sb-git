import { useState } from 'react';
import { api, getStoredUser, listOf } from '../lib/api';
import { useApi } from '../lib/hooks';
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
  // Ronde 5 (P2): pilihan Owner — akun sendiri atau organisasi yang
  // dimiliki user (hanya owner org yang boleh membuat repo org).
  const [owner, setOwner] = useState('');
  const myOrgs = useApi(() => api<Record<string, unknown>>('/api/v1/user/orgs'));
  const orgList = listOf<{ slug: string; name?: string; role?: string }>(myOrgs.data)
    .filter((o) => o.role === 'owner');
  const ownerIsOrg = owner !== '';
  const isImport = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('import') === '1';
  // R-7 (parity/repo): buat repo dari template — `?template=owner/repo`
  // di URL (dari tombol "Use this template" di halaman repo template)
  // atau diisi manual di form. Isi template disalin sebagai satu
  // commit awal, tanpa riwayat template (GitHub-style generate).
  const templateParam = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('template') ?? '';
  const [templateRepo, setTemplateRepo] = useState(templateParam);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (isImport) {
        if (ownerIsOrg) {
          setError('Import into an organization is not supported yet — import into your personal account first, then transfer.');
          setBusy(false);
          return;
        }
        const r = await api<{ repo: { name: string } }>('/api/v1/repos/import', {
          body: { url: importUrl, name },
        });
        navigate(`#/${encodeURIComponent(user?.username ?? '')}/${encodeURIComponent(r.repo?.name ?? name)}`);
      } else if (ownerIsOrg) {
        // R-7: generate dari template ke org — owner = slug org.
        if (templateRepo.trim()) {
          const [tOwner, tRepo] = templateRepo.trim().split('/');
          if (!tOwner || !tRepo) throw new Error('Template must be "owner/repo".');
          const r = await api<{ repo: { name: string } }>(`/api/v1/repos/${encodeURIComponent(tOwner)}/${encodeURIComponent(tRepo)}/generate`, {
            body: { name, description, visibility, owner },
          });
          navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(r.repo?.name ?? name)}`);
          return;
        }
        const r = await api<{ repo: { name: string } }>(`/api/v1/orgs/${encodeURIComponent(owner)}/repos`, {
          body: { name, description, visibility, init_readme: initReadme, gitignore, license },
        });
        navigate(`#/${encodeURIComponent(owner)}/${encodeURIComponent(r.repo?.name ?? name)}`);
      } else {
        // R-7: generate dari template ke akun pribadi.
        if (templateRepo.trim()) {
          const [tOwner, tRepo] = templateRepo.trim().split('/');
          if (!tOwner || !tRepo) throw new Error('Template must be "owner/repo".');
          const r = await api<{ repo: { name: string } }>(`/api/v1/repos/${encodeURIComponent(tOwner)}/${encodeURIComponent(tRepo)}/generate`, {
            body: { name, description, visibility },
          });
          navigate(`#/${encodeURIComponent(user?.username ?? '')}/${encodeURIComponent(r.repo?.name ?? name)}`);
          return;
        }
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
          <label className="block text-sm">
            <span className="mb-1 block">Owner *</span>
            <select
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              className="w-full rounded-md border border-[#30363d] bg-[#21262d] px-2 py-2 text-sm"
            >
              <option value="">{user?.username ?? ''} (personal account)</option>
              {orgList.map((o) => (
                <option key={o.slug} value={o.slug}>{o.slug} (organization)</option>
              ))}
            </select>
            {orgList.length === 0 && !myOrgs.loading && (
              <span className="mt-1 block text-xs text-[#7d8590]">Only organizations you own appear here. Create one from the “+” menu → New organization.</span>
            )}
          </label>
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
              <label className="block text-sm">
                <span className="mb-1 block">Repository template (optional)</span>
                <Input value={templateRepo} onChange={(e) => setTemplateRepo(e.target.value)} placeholder="owner/repo" />
                <span className="mt-1 block text-xs text-[#7d8590]">Create from a template repository — its files become the first commit, without the template&apos;s history. Leave empty for a blank repository.</span>
              </label>
              {templateRepo.trim() && (
                <p className="rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-xs text-[#7d8590]">
                  Creating from template <span className="font-mono text-[#e6edf3]">{templateRepo.trim()}</span> — the README, .gitignore and license below are ignored; the template&apos;s files are used instead.
                </p>
              )}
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
