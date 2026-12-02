import { useState } from 'react';
import { api, listOf, repoFull, repoName, repoOwner, starCount, type Issue, type PullRequest, type Repo, type SearchResult, type User } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select, timeAgo } from '../components/ui';
import { repoUrl } from '../lib/router';

export default function SearchPage({ q }: { q: string }) {
  const [query, setQuery] = useState(q);
  const [type, setType] = useState<string>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('type') ?? 'repos');
  const params = new URLSearchParams({ q, type });
  const res = useApi(() => api<SearchResult>(`/api/v1/search?${params.toString()}`), [q, type]);
  const data = res.data;
  // The search endpoint returns {type, results: [...]} for every type.
  const results = listOf<Record<string, unknown>>(data);
  const repos = (type === 'repos' ? results : []) as unknown as Repo[];
  const issues = (type === 'issues' ? results : []) as unknown as Issue[];
  const pulls = (type === 'prs' ? results : []) as unknown as PullRequest[];
  const users = (type === 'users' ? results : []) as unknown as User[];
  const code = (type === 'code' ? results : []) as unknown as { path: string; repo?: string; line?: number; text?: string; matches?: string[] }[];
  const codeScoped = (data as { scoped?: boolean } | null)?.scoped;
  const codeReposSearched = (data as { repos_searched?: number } | null)?.repos_searched;

  return (
    <div>
      <PageTitle title="Search" subtitle="Qualifiers are forwarded to the API: repo:, org:, user:, language:, label:, author:, is:open|closed|merged, stars:>n" />
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (query.trim()) window.location.hash = `#/search?q=${encodeURIComponent(query.trim())}&type=${type}`; }}>
        <Input className="max-w-lg" placeholder="Search… (try: repo:owner/name, is:open, stars:>10)" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Select value={type} onChange={(e) => setType(e.target.value)} aria-label="Type">
          <option value="repos">Repositories</option>
          <option value="issues">Issues</option>
          <option value="prs">Pull requests</option>
          <option value="code">Code</option>
          <option value="users">Users</option>
        </Select>
        <Button type="submit">Search</Button>
      </form>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && (
        <>
          {type === 'repos' && (repos.length === 0 ? <Empty title="No repositories found" /> : (
            <ul className="space-y-2">{repos.map((r) => (
              <Card key={repoFull(r)} className="px-4 py-3">
                <a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm font-semibold">{repoFull(r)}</a>
                {r.description && <p className="mt-0.5 text-sm text-[#7d8590]">{r.description}</p>}
                <p className="mt-1 text-xs text-[#7d8590]">{starCount(r)} stars · updated {timeAgo(r.updated_at)}</p>
              </Card>
            ))}</ul>
          ))}
          {type === 'issues' && (issues.length === 0 ? <Empty title="No issues found" /> : (
            <ul className="space-y-2">{issues.map((it) => (
              <Card key={it.number} className="px-4 py-3"><p className="text-sm font-semibold">{it.title}</p><p className="text-xs text-[#7d8590]">#{it.number} · {it.state} · {timeAgo(it.created_at)}</p></Card>
            ))}</ul>
          ))}
          {type === 'prs' && (pulls.length === 0 ? <Empty title="No pull requests found" /> : (
            <ul className="space-y-2">{(pulls as PullRequest[]).map((p) => (
              <Card key={p.number} className="px-4 py-3"><p className="text-sm font-semibold">{p.title}</p><p className="text-xs text-[#7d8590]">#{p.number} · {p.state} · {timeAgo(p.created_at)}</p></Card>
            ))}</ul>
          ))}
          {type === 'users' && (users.length === 0 ? <Empty title="No users found" /> : (
            <ul className="space-y-2">{(users as User[]).map((u) => (
              <Card key={u.username} className="px-4 py-3"><a href={`#/${u.username}`} className="text-sm font-semibold">{u.username}</a>{u.bio && <p className="text-sm text-[#7d8590]">{u.bio}</p>}</Card>
            ))}</ul>
          ))}
          {type === 'code' && (code.length === 0 ? <Empty title="No code matches" hint={codeScoped ? 'No matches in this repository.' : 'No matches in any repository you can see. Narrow with repo:owner/name or language:.'} /> : (
            <>
              <p className="mb-2 text-xs text-[#7d8590]">{codeScoped ? 'Scoped to one repository (repo:) — remove repo: to search globally.' : `Searched ${codeReposSearched ?? 'all'} ${codeReposSearched === 1 ? 'repository' : 'repositories'} you can see.`}</p>
              <ul className="space-y-2">{code.map((c, i) => (
                <Card key={i} className="px-4 py-3">
                  <p className="text-sm font-semibold">{c.repo ? `${c.repo} · ` : ''}{c.path}{c.line !== undefined && <span className="font-normal text-[#7d8590]">:{c.line}</span>}</p>
                  {c.text !== undefined && <pre className="mt-1 whitespace-pre-wrap text-xs">{c.text}</pre>}
                  {(c.matches ?? []).map((m, j) => <pre key={j} className="mt-1 whitespace-pre-wrap text-xs">{m}</pre>)}
                </Card>
              ))}</ul>
            </>
          ))}
        </>
      )}
      <p className="mt-4 text-xs text-[#7d8590]">Code search is global across repositories you can see; add repo:owner/name to scope it to one repository.</p>
    </div>
  );
}

export function GlobalIssuesPage() {
  return <GlobalList kind="issues" />;
}
export function GlobalPullsPage() {
  return <GlobalList kind="prs" />;
}

function GlobalList({ kind }: { kind: 'issues' | 'prs' }) {
  const [state, setState] = useState('open');
  const res = useApi(
    () => api<Record<string, unknown>>(`/api/v1/search?q=${encodeURIComponent(`is:${state}`)}&type=${kind}`),
    [state, kind],
  );
  const items = kind === 'issues' ? listOf<Issue>(res.data) : listOf<PullRequest>(res.data);
  return (
    <div>
      <PageTitle title={kind === 'issues' ? 'Your issues' : 'Your pull requests'} subtitle="Across all repositories you can see" />
      <div className="mb-4 flex gap-2">
        <Select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="open">Open</option><option value="closed">Closed</option><option value="all">All</option>
        </Select>
      </div>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {!res.loading && !res.error && items.length === 0 && <Empty title="Nothing here yet" />}
      <ul className="space-y-2">
        {items.map((it) => (
          <Card key={it.number} className="px-4 py-3">
            <p className="text-sm font-semibold">{it.title}</p>
            <p className="text-xs text-[#7d8590]">#{it.number} · {it.state} · {timeAgo(it.created_at)}</p>
          </Card>
        ))}
      </ul>
    </div>
  );
}
