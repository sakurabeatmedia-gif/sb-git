import { useState } from 'react';
import { api, getStoredUser, goLogin, listOf, unwrap, type Gist } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, SignInPrompt, Textarea, timeAgo } from '../components/ui';
import { navigate } from '../lib/router';

function gistFiles(g: Gist): { filename: string; content?: string }[] {
  if (!g.files) return [];
  if (Array.isArray(g.files)) return g.files;
  return Object.entries(g.files).map(([filename, f]) => ({ filename, content: f.content }));
}

export function GistsPage() {
  const me = getStoredUser();
  const [description, setDescription] = useState('');
  const [filename, setFilename] = useState('');
  const [content, setContent] = useState('');
  const [isPublic, setIsPublic] = useState(true);
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/gists'));
  const list = listOf<Gist>(res.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<Record<string, unknown>>('/api/v1/gists', {
        body: { description, public: isPublic, files: { [filename || 'snippet.txt']: { content } } },
      });
      const created = unwrap<Gist>(r, 'gist');
      if (!created?.id) throw new Error('Gist created, but the server did not return its id.');
      navigate(`#/gists/${created.id}`);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Gists" subtitle="Share code snippets — each gist is a small git repository with revisions" />
      <div className="grid gap-6 lg:grid-cols-2">
        <div>
          <h2 className="mb-2 text-base font-semibold">All gists</h2>
          {res.loading && <Loading />}
          {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
          {!res.loading && !res.error && list.length === 0 && <Empty title="No gists yet" hint="Create your first gist on the right." />}
          <ul className="space-y-2">
            {list.map((g) => (
              <Card key={g.id} className="px-4 py-3">
                <a href={`#/gists/${g.id}`} className="text-sm font-semibold">{g.description || gistFiles(g)[0]?.filename || g.id}</a>
                <p className="mt-0.5 text-xs text-[#7d8590]">
                  {g.public ? 'Public' : 'Secret'} · {g.owner ?? ''} · {timeAgo(g.created_at)} · {g.stars ?? 0} stars · {g.forks ?? 0} forks
                </p>
              </Card>
            ))}
          </ul>
        </div>
        <Card className="h-fit p-5">
          <h2 className="mb-3 text-base font-semibold">New gist</h2>
          {me ? (
            <form onSubmit={create} className="space-y-3">
              <Input placeholder="Gist description…" value={description} onChange={(e) => setDescription(e.target.value)} />
              <Input placeholder="Filename (e.g. hello.py)" value={filename} onChange={(e) => setFilename(e.target.value)} required />
              <Textarea placeholder="Code…" value={content} onChange={(e) => setContent(e.target.value)} rows={10} className="font-mono text-xs" required />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={isPublic} onChange={(e) => setIsPublic(e.target.checked)} /> Public gist
                <span className="text-xs text-[#7d8590]">(unchecked = secret, visible only with the link)</span>
              </label>
              {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
              <Button type="submit" variant="success">Create gist</Button>
            </form>
          ) : (
            <SignInPrompt action="create a gist" />
          )}
        </Card>
      </div>
    </div>
  );
}

export function GistDetailPage({ id }: { id: string }) {
  const me = getStoredUser();
  const [comment, setComment] = useState('');
  const [msg, setMsg] = useState('');
  const g = useApi(() => api<Record<string, unknown>>(`/api/v1/gists/${id}`));
  const comments = useApi(() => api<Record<string, unknown>>(`/api/v1/gists/${id}/comments`));
  // GET /gists/:id mengembalikan {gist: {...}} — unwrap.
  const gist = unwrap<Gist>(g.data, 'gist');
  const clist = listOf<{ id: string | number; body: string; author?: string; created_at?: string }>(comments.data);

  async function act(path: string, label: string) {
    if (!me) { goLogin(); return; }
    try {
      await api(`/api/v1/gists/${id}/${path}`, { method: 'POST' });
      setMsg(`${label} done.`);
      g.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function postComment(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/gists/${id}/comments`, { body: { body: comment } });
      setComment('');
      comments.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (g.loading) return <Loading />;
  if (g.error) return <ErrorBox err={g.error} onRetry={g.reload} />;
  if (!gist) return <Empty title="Gist not found" />;

  return (
    <div>
      <PageTitle
        title={gist.description || gistFiles(gist)[0]?.filename || id}
        subtitle={`${gist.public ? 'Public' : 'Secret'} · ${gist.owner ?? ''} · ${timeAgo(gist.created_at)}`}
        actions={<>
          <Button onClick={() => act('star', 'Starred')}>Star ({gist.stars ?? 0})</Button>
          <Button onClick={() => act('fork', 'Forked')}>Fork ({gist.forks ?? 0})</Button>
        </>}
      />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      {gistFiles(gist).map((f) => (
        <Card key={f.filename} className="mb-4 overflow-x-auto p-4">
          <p className="mb-2 text-sm font-semibold">{f.filename}</p>
          <pre className="whitespace-pre-wrap text-xs leading-relaxed">{f.content ?? ''}</pre>
        </Card>
      ))}
      <h2 className="mb-2 text-base font-semibold">Comments</h2>
      <ul className="space-y-2">
        {clist.map((c) => (
          <Card key={String(c.id)} className="p-3">
            <p className="text-xs text-[#7d8590]">{c.author ?? ''} · {timeAgo(c.created_at)}</p>
            <p className="mt-1 text-sm">{c.body}</p>
          </Card>
        ))}
      </ul>
      <Card className="mt-3 p-4">
        {me ? (
          <form onSubmit={postComment} className="flex gap-2">
            <Input placeholder="Leave a comment…" value={comment} onChange={(e) => setComment(e.target.value)} required />
            <Button type="submit">Comment</Button>
          </form>
        ) : (
          <SignInPrompt action="comment on this gist" />
        )}
      </Card>
    </div>
  );
}
