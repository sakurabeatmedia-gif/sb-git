import { useState } from 'react';
import { api, listOf, type Notification } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select, timeAgo } from '../components/ui';

export default function NotificationsPage() {
  const [filter, setFilter] = useState('');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const params = new URLSearchParams();
  if (filter === 'unread') params.set('unread', 'true');
  if (filter === 'done') params.set('done', 'true');
  if (filter === 'saved') params.set('saved', 'true');
  if (query) params.set('q', query);
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/notifications?${params.toString()}`), [filter, query]);
  const [msg, setMsg] = useState('');
  const list = listOf<Notification>(res.data);

  async function patch(id: string | number, body: Record<string, unknown>) {
    try {
      await api(`/api/v1/notifications/${id}`, { method: 'PATCH', body });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function unsubscribe(repo: string) {
    if (!repo) return;
    try {
      await api('/api/v1/notifications/unsubscribe', { body: { repo } });
      setMsg(`Unsubscribed from ${repo}.`);
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function readAll() {
    try {
      await api('/api/v1/notifications/read-all', { method: 'POST' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle
        title="Notifications"
        subtitle="Inbox grouped by repository — mark read, save, or mark done"
        actions={<Button onClick={readAll}>Mark all as read</Button>}
      />
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(q); }}>
        <Select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter">
          <option value="">All</option>
          <option value="unread">Unread (is:unread)</option>
          <option value="done">Done</option>
          <option value="saved">Saved</option>
        </Select>
        <Input className="max-w-xs" placeholder="Filter: reason:, repo:, is:unread…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button type="submit">Filter</Button>
      </form>
      {msg && <p className="mb-3 text-sm text-[#f85149]">{msg}</p>}
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && list.length === 0 && <Empty title="No notifications" hint="You will be notified when you are assigned, mentioned, or a thread you follow changes." />}
      <ul className="space-y-2">
        {list.map((n) => {
          const unread = n.unread ?? n.read === false;
          const repo = n.repo ?? n.repository ?? '';
          return (
            <Card key={String(n.id)} className={`px-4 py-3 ${unread ? 'border-l-4 border-l-[#58a6ff]' : ''}`}>
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{n.title ?? n.subject ?? 'Notification'}</p>
                  <p className="mt-0.5 text-xs text-[#7d8590]">
                    {repo && <span>{repo} · </span>}{n.reason ?? ''} · {timeAgo(n.created_at)}
                  </p>
                </div>
                <div className="flex gap-1">
                  {unread
                    ? <Button variant="ghost" onClick={() => patch(n.id, { read: true })}>Mark read</Button>
                    : <Button variant="ghost" onClick={() => patch(n.id, { read: false })}>Mark unread</Button>}
                  <Button variant="ghost" onClick={() => patch(n.id, { done: true })}>Done</Button>
                  <Button variant="ghost" onClick={() => patch(n.id, { saved: true })}>Save</Button>
                  <Button variant="ghost" onClick={() => unsubscribe(repo)}>Unsubscribe</Button>
                </div>
              </div>
            </Card>
          );
        })}
      </ul>
    </div>
  );
}
