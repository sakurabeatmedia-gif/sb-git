import { useState } from 'react';
import { api, getStoredUser, goLogin, listOf, unwrap, type Discussion } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, Markdown, PageTitle, Select, SignInPrompt, Textarea, timeAgo } from '../components/ui';
import { Reactions } from '../components/Reactions';

const CATEGORIES = ['Announcements', 'Q&A', 'Ideas', 'General'];

export function DiscussionsPage({ owner, repo }: { owner: string; repo: string }) {
  const me = getStoredUser();
  const [category, setCategory] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [cat, setCat] = useState('General');
  const [msg, setMsg] = useState('');
  const res = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/discussions${category ? `?category=${encodeURIComponent(category)}` : ''}`),
    [category],
  );
  const list = listOf<Discussion>(res.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/discussions`, { body: { title, body, category: cat } });
      setTitle(''); setBody('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Discussions" subtitle={`${owner}/${repo} — ask questions, share ideas, make announcements`} />
      <div className="mb-4 flex gap-2">
        <Select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
        </Select>
      </div>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && list.length === 0 && <Empty title="No discussions yet" hint="Start the first discussion below." />}
      <ul className="space-y-2">
        {list.map((d) => (
          <Card key={String(d.id)} className="px-4 py-3">
            {/* Rute detail diskusi memakai NUMBER (:n), bukan UUID id —
                tautan lama (d.id) selalu mendarat di 404/NaN. */}
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/discussions/${d.number ?? d.id}`} className="text-sm font-semibold">{d.title}</a>
            <p className="mt-0.5 text-xs text-[#7d8590]">
              {d.category ?? ''} · {d.author ?? ''} · {timeAgo(d.created_at)} · {d.upvotes ?? 0} upvotes · {d.comments_count ?? 0} comments
              {d.answer_id ? ' · Answered' : ''}
            </p>
          </Card>
        ))}
      </ul>
      <Card className="mt-6 p-5">
        <h2 className="mb-3 text-base font-semibold">New discussion</h2>
        {me ? (
          <form onSubmit={create} className="space-y-3">
            <Select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category">
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
            <Input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} required />
            <Textarea placeholder="Body (Markdown)…" value={body} onChange={(e) => setBody(e.target.value)} rows={6} />
            {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
            <Button type="submit" variant="success">Start discussion</Button>
          </form>
        ) : (
          <SignInPrompt action="start a discussion" />
        )}
      </Card>
    </div>
  );
}

export function DiscussionDetailPage({ owner, repo, id }: { owner: string; repo: string; id: string }) {
  const me = getStoredUser();
  const [comment, setComment] = useState('');
  const [msg, setMsg] = useState('');
  const d = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/discussions/${id}`));
  // GET /discussions/:n sudah mengembalikan {discussion, comments} —
  // tidak ada endpoint GET .../comments terpisah (halaman ini dulu
  // memanggilnya dan selalu 404, sehingga komentar tak pernah tampil).
  const disc = unwrap<Discussion>(d.data, 'discussion');
  const clist = listOf<{ id: string | number; body: string; author?: string; created_at?: string }>((d.data as { comments?: unknown } | null)?.comments);

  async function postComment(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/discussions/${id}/comments`, { body: { body: comment } });
      setComment('');
      d.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function upvote() {
    if (!me) { goLogin(); return; }
    try { await api(`/api/v1/repos/${owner}/${repo}/discussions/${id}/upvote`, { method: 'POST' }); d.reload(); }
    catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function markAnswer(commentId: string | number) {
    if (!me) { goLogin(); return; }
    try {
      await api(`/api/v1/repos/${owner}/${repo}/discussions/${id}/answer/${commentId}`, { method: 'POST' });
      d.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function convertToIssue() {
    if (!me) { goLogin(); return; }
    try {
      const r = await api<{ number: number }>(`/api/v1/repos/${owner}/${repo}/discussions/${id}/convert-to-issue`, { method: 'POST' });
      setMsg(`Converted to issue #${r.number}.`);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (d.loading) return <Loading />;
  if (d.error) return <ErrorBox err={d.error} onRetry={d.reload} />;
  if (!disc) return <Empty title="Discussion not found" />;

  return (
    <div>
      <PageTitle
        title={disc.title}
        subtitle={`${disc.category ?? ''} · by ${disc.author ?? ''} · ${timeAgo(disc.created_at)}`}
        actions={<><Button onClick={upvote}>Upvote ({disc.upvotes ?? 0})</Button><Button onClick={convertToIssue}>Convert to issue</Button></>}
      />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <Card className="p-4">
        {disc.body ? <Markdown source={disc.body} /> : <p className="text-sm text-[#7d8590]">No body.</p>}
        {/* Reactions di Discussions (ronde 6, P2-A) — backend sudah
            mendukung subjek discussion/discussion_comment sejak P1-A. */}
        <Reactions owner={owner} repo={repo} subjectType="discussion" subjectId={disc.id ? String(disc.id) : null} />
      </Card>
      <h2 className="mb-2 mt-6 text-base font-semibold">Comments</h2>
      <ul className="space-y-3">
        {clist.map((c) => (
          <Card key={String(c.id)} className="p-4">
            <p className="text-xs text-[#7d8590]">
              {c.author ?? ''} · {timeAgo(c.created_at)}
              {disc.answer_id && String(disc.answer_id) === String(c.id) ? ' · Marked as answer' : ''}
            </p>
            <div className="mt-1"><Markdown source={c.body} /></div>
            <Reactions owner={owner} repo={repo} subjectType="discussion_comment" subjectId={c.id ? String(c.id) : null} />
            {me && disc.category === 'Q&A' && (
              <Button className="mt-2" variant="ghost" onClick={() => markAnswer(c.id)}>Mark as answer</Button>
            )}
          </Card>
        ))}
        {clist.length === 0 && !d.loading && <p className="text-sm text-[#7d8590]">No comments yet.</p>}
      </ul>
      <Card className="mt-4 p-4">
        {me ? (
          <form onSubmit={postComment} className="space-y-3">
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={4} placeholder="Write a comment…" required />
            <Button type="submit" variant="success">Comment</Button>
          </form>
        ) : (
          <SignInPrompt action="comment on this discussion" />
        )}
      </Card>
    </div>
  );
}
