import { useState } from 'react';
import { api, getStoredUser, goLogin, listOf, unwrapWikiPage, type WikiPage } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, Markdown, PageTitle, Textarea } from '../components/ui';

export function WikiPageView({ owner, repo, page }: { owner: string; repo: string; page?: string }) {
  const me = getStoredUser();
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState('');
  const [message, setMessage] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [msg, setMsg] = useState('');
  const list = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/wiki`));
  const pages = listOf<WikiPage>(list.data);
  const current = useApi(
    () => page ? api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/wiki/${encodeURIComponent(page)}`) : Promise.resolve(null),
    [page],
  );
  // GET /wiki/:page mengembalikan {page, content} — padankan ke WikiPage.
  const cur = unwrapWikiPage(current.data);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!me) { goLogin(); return; }
    const title = page ?? newTitle;
    if (!title) return;
    try {
      await api(`/api/v1/repos/${owner}/${repo}/wiki/${encodeURIComponent(title)}`, {
        method: 'PUT', body: { content, message: message || `Update ${title}` },
      });
      setEditing(false);
      setMsg('Wiki page saved.');
      list.reload();
      current.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Wiki" subtitle={`${owner}/${repo} — pages live in a separate wiki git repository`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="grid gap-6 lg:grid-cols-3">
        <div>
          <h2 className="mb-2 text-base font-semibold">Pages</h2>
          {list.loading && <Loading />}
          {list.error && <ErrorBox err={list.error} onRetry={list.reload} />}
          <ul className="space-y-1">
            {pages.map((p) => {
              const name = p.title ?? p.name ?? p.slug ?? '';
              return (
                <li key={name}>
                  <a href={`#/${owner}/${repo}/wiki/${encodeURIComponent(name)}`} className={`block rounded-md px-3 py-2 text-sm ${page === name ? 'bg-[#21262d] font-semibold' : 'hover:bg-[#161b22]'}`}>{name}</a>
                </li>
              );
            })}
            {pages.length === 0 && !list.loading && !list.error && <li className="text-sm text-[#7d8590]">No wiki pages yet.</li>}
          </ul>
          <Card className="mt-4 p-3">
            <h3 className="text-sm font-semibold">New page</h3>
            <form onSubmit={(e) => { e.preventDefault(); if (!me) { goLogin(); return; } setEditing(true); setContent(''); }} className="mt-2 flex gap-2">
              <Input placeholder="Page title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} required />
              <Button type="submit">Create</Button>
            </form>
          </Card>
        </div>
        <div className="lg:col-span-2">
          {!page && !editing && <Empty title="Select a wiki page" hint="Or create a new page from the sidebar." />}
          {page && current.loading && <Loading />}
          {page && current.error && <ErrorBox err={current.error} onRetry={current.reload} />}
          {page && cur && !editing && (
            <Card className="p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-lg font-semibold">{cur.title ?? cur.name ?? page}</h2>
                <Button onClick={() => { if (!me) { goLogin(); return; } setContent(cur.content ?? ''); setEditing(true); }}>Edit</Button>
              </div>
              <Markdown source={cur.content ?? ''} />
            </Card>
          )}
          {editing && (
            <Card className="p-5">
              <form onSubmit={save} className="space-y-3">
                <h2 className="text-lg font-semibold">Editing: {page ?? newTitle}</h2>
                <Textarea value={content} onChange={(e) => setContent(e.target.value)} rows={16} className="font-mono text-xs" placeholder="Wiki content (Markdown)…" />
                <Input placeholder="Edit message (optional)" value={message} onChange={(e) => setMessage(e.target.value)} />
                <div className="flex gap-2">
                  <Button type="submit" variant="success">Save page</Button>
                  <Button onClick={() => setEditing(false)}>Cancel</Button>
                </div>
              </form>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
