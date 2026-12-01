import { api, listOf, repoFull, repoName, repoOwner, starCount, type Repo } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Card, Empty, ErrorBox, Loading, PageTitle, timeAgo } from '../components/ui';
import { repoUrl } from '../lib/router';

export default function ExplorePage() {
  const trending = useApi(() => api<Record<string, unknown>>('/api/v1/explore/trending'));
  const topics = useApi(() => api<Record<string, unknown>>('/api/v1/explore/topics'));
  const trepos = listOf<Repo>(trending.data);
  const tlist = listOf<{ name: string; count?: number; repos?: number }>(topics.data);

  return (
    <div>
      <PageTitle title="Explore" subtitle="Trending repositories by star velocity over the last 7 days, and topics across this instance" />
      <h2 className="mb-2 text-base font-semibold">Trending</h2>
      {trending.loading && <Loading />}
      {trending.error && <ErrorBox err={trending.error} onRetry={trending.reload} />}
      {!trending.loading && !trending.error && trepos.length === 0 && <Empty title="Nothing trending yet" hint="Repositories gain stars over the last 7 days to appear here." />}
      <ul className="space-y-2">
        {trepos.map((r) => (
          <Card key={repoFull(r)} className="px-4 py-3">
            <a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm font-semibold">{repoFull(r)}</a>
            {r.description && <p className="mt-0.5 text-sm text-[#7d8590]">{r.description}</p>}
            <p className="mt-1 text-xs text-[#7d8590]">{starCount(r)} stars · updated {timeAgo(r.updated_at)}</p>
          </Card>
        ))}
      </ul>
      <h2 className="mb-2 mt-8 text-base font-semibold">Topics</h2>
      {topics.loading && <Loading />}
      {topics.error && <ErrorBox err={topics.error} onRetry={topics.reload} />}
      <div className="flex flex-wrap gap-2">
        {tlist.map((t) => (
          <a key={t.name} href={`#/search?q=${encodeURIComponent(`topic:${t.name}`)}`} className="rounded-full border border-[#30363d] bg-[#161b22] px-3 py-1 text-sm">
            {t.name}{t.count !== undefined ? ` (${t.count})` : ''}
          </a>
        ))}
        {tlist.length === 0 && !topics.loading && !topics.error && <p className="text-sm text-[#7d8590]">No topics yet.</p>}
      </div>
    </div>
  );
}
