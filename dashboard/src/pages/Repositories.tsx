import { useState } from 'react';
import { api, getStoredUser, listOf, repoFull, repoName, repoOwner, starCount, type Repo } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select, timeAgo } from '../components/ui';
import { repoUrl } from '../lib/router';

export default function Repositories() {
  const user = getStoredUser();
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('updated');
  const [visibility, setVisibility] = useState('');
  const [query, setQuery] = useState('');

  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (sort) params.set('sort', sort);
  if (visibility) params.set('visibility', visibility);
  if (user?.username) params.set('owner', user.username);
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos?${params.toString()}`), [query, sort, visibility]);

  const repos = listOf<Repo>(res.data);

  return (
    <div>
      <PageTitle
        title="Your repositories"
        subtitle="Search, sort and filter the repositories you own."
        actions={<Button onClick={() => { window.location.hash = '#/new'; }}>New repository</Button>}
      />
      <form
        className="mb-4 flex flex-wrap gap-2"
        onSubmit={(e) => { e.preventDefault(); setQuery(q); }}
      >
        <Input className="max-w-sm" placeholder="Find a repository…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          <option value="updated">Last updated</option>
          <option value="stars">Most stars</option>
          <option value="name">Name</option>
        </Select>
        <Select value={visibility} onChange={(e) => setVisibility(e.target.value)} aria-label="Visibility">
          <option value="">All visibility</option>
          <option value="public">Public</option>
          <option value="private">Private</option>
        </Select>
        <Button type="submit">Search</Button>
      </form>

      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && repos.length === 0 && (
        <Empty title="No repositories found" hint="Try a different search, or create a new repository." />
      )}
      <ul className="space-y-2">
        {repos.map((r) => (
          <Card key={repoFull(r)} className="px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-2">
              <a href={repoUrl(repoOwner(r), repoName(r))} className="text-base font-semibold">{repoFull(r)}</a>
              <span className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-[#7d8590]">
                {r.visibility ?? (r.private ? 'Private' : 'Public')}
              </span>
            </div>
            {r.description && <p className="mt-1 text-sm text-[#7d8590]">{r.description}</p>}
            <p className="mt-1 text-xs text-[#7d8590]">
              {r.language ? `${r.language} · ` : ''}{starCount(r)} stars · updated {timeAgo(r.updated_at)}
            </p>
          </Card>
        ))}
      </ul>
    </div>
  );
}
