import { useState } from 'react';
import { api, listOf, type Release } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, Markdown, PageTitle, Textarea, timeAgo } from '../components/ui';

export function ReleasesPage({ owner, repo }: { owner: string; repo: string }) {
  const [tag, setTag] = useState('');
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [prerelease, setPrerelease] = useState(false);
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/releases`));
  const list = listOf<Release>(res.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/releases`, { body: { tag_name: tag, name, body, draft, prerelease } });
      setTag(''); setName(''); setBody('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Releases" subtitle={`${owner}/${repo} — tags become releases; binaries are release assets`} />
      <div className="grid gap-6 lg:grid-cols-2">
        <div>
          {res.loading && <Loading />}
          {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
          {!res.loading && !res.error && list.length === 0 && <Empty title="No releases yet" hint="Create the first release on the right." />}
          <ul className="space-y-3">
            {list.map((r) => (
              <Card key={String(r.id)} className="p-4">
                <p className="font-semibold">{r.name ?? r.tag_name} <span className="text-xs text-[#7d8590]">{r.tag_name}</span></p>
                <p className="text-xs text-[#7d8590]">{timeAgo(r.created_at)} {r.draft ? '· Draft' : ''} {r.prerelease ? '· Pre-release' : ''}</p>
                {r.body && <div className="mt-2"><Markdown source={r.body} /></div>}
                {(r.assets ?? []).length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {(r.assets ?? []).map((a) => (
                      <li key={String(a.id)} className="text-sm">
                        <a href={`/api/v1/repos/${owner}/${repo}/releases/${r.id}/assets/${a.id}/download`}>{a.name}</a>
                        <span className="text-xs text-[#7d8590]"> {a.size ? `(${a.size} bytes)` : ''}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            ))}
          </ul>
        </div>
        <Card className="h-fit p-5">
          <h2 className="mb-3 text-base font-semibold">New release</h2>
          <form onSubmit={create} className="space-y-3">
            <label className="block text-sm"><span className="mb-1 block">Tag *</span><Input value={tag} onChange={(e) => setTag(e.target.value)} required placeholder="v1.0.0 — created if missing" /></label>
            <label className="block text-sm"><span className="mb-1 block">Release title</span><Input value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label className="block text-sm"><span className="mb-1 block">Notes (Markdown)</span><Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={6} /></label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Draft</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={prerelease} onChange={(e) => setPrerelease(e.target.checked)} /> Pre-release</label>
            {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
            <Button type="submit" variant="success">Publish release</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
