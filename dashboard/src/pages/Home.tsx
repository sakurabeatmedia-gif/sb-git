import { api, getStoredUser, listOf, repoFull, repoName, repoOwner, starCount, type ActivityItem, type Issue, type PullRequest, type Repo } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Loading, PageTitle, StateBadge, timeAgo } from '../components/ui';
import { repoUrl } from '../lib/router';

export default function Home() {
  const user = getStoredUser();
  const activity = useApi(() => api<Record<string, unknown>>('/api/v1/activity'));
  const myRepos = useApi(() => api<Record<string, unknown>>(`/api/v1/repos?owner=${encodeURIComponent(user?.username ?? '')}&sort=updated`));
  const myIssues = useApi(() => api<Record<string, unknown>>(`/api/v1/search?q=${encodeURIComponent(`author:${user?.username ?? ''} is:open`)}&type=issues`));

  const acts = listOf<ActivityItem>(activity.data);
  const repos = listOf<Repo>(myRepos.data).slice(0, 10);
  const issues = listOf<Issue>(myIssues.data).slice(0, 10);
  const prs = listOf<PullRequest>(myIssues.data).filter((p) => 'base' in (p as object));

  return (
    <div>
      <PageTitle
        title={`Welcome back, ${user?.username ?? ''}`}
        subtitle="Recent activity across SB Git, your repositories, and your open issues and pull requests."
        actions={<><Button onClick={() => { window.location.hash = '#/new'; }}>New repository</Button></>}
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <h2 className="mb-2 text-base font-semibold">Recent activity</h2>
          {activity.loading && <Loading />}
          {activity.error && <ErrorBox err={activity.error} onRetry={activity.reload} />}
          {!activity.loading && !activity.error && acts.length === 0 && (
            <Empty title="No recent activity" hint="Pushes, issues and pull requests will show up here." />
          )}
          <ul className="space-y-2">
            {acts.map((a, i) => (
              <Card key={String(a.id ?? i)} className="px-4 py-3">
                <p className="text-sm">
                  <span className="font-semibold text-[#58a6ff]">{a.actor ?? ''}</span>{' '}
                  <span className="text-[#7d8590]">{a.type}</span>{' '}
                  {a.repo && <a href={repoUrl(String(a.repo).split('/')[0], String(a.repo).split('/')[1])}>{String(a.repo)}</a>}
                </p>
                {a.title && <p className="mt-0.5 text-sm text-[#e6edf3]">{String(a.title)}</p>}
                {a.created_at && <p className="mt-0.5 text-xs text-[#7d8590]">{timeAgo(String(a.created_at))}</p>}
              </Card>
            ))}
          </ul>

          <h2 className="mb-2 mt-6 text-base font-semibold">Your open issues &amp; pull requests</h2>
          {myIssues.loading && <Loading />}
          {myIssues.error && <ErrorBox err={myIssues.error} onRetry={myIssues.reload} />}
          {!myIssues.loading && !myIssues.error && issues.length === 0 && prs.length === 0 && (
            <Empty title="Nothing open" hint="Issues and pull requests you created or are assigned to will appear here." />
          )}
          <ul className="space-y-2">
            {issues.map((it) => (
              <Card key={it.number} className="flex items-center gap-3 px-4 py-3">
                <StateBadge state={it.state} />
                <span className="min-w-0 flex-1 truncate text-sm">{it.title}</span>
                <span className="text-xs text-[#7d8590]">{timeAgo(it.created_at)}</span>
              </Card>
            ))}
          </ul>
        </div>

        <div>
          <div className="flex items-center justify-between">
            <h2 className="mb-2 text-base font-semibold">Your repositories</h2>
            <a href="#/repositories" className="text-xs">View all</a>
          </div>
          {myRepos.loading && <Loading />}
          {myRepos.error && <ErrorBox err={myRepos.error} onRetry={myRepos.reload} />}
          {!myRepos.loading && !myRepos.error && repos.length === 0 && (
            <Empty title="No repositories yet" hint="Create your first repository to get started." />
          )}
          <ul className="space-y-2">
            {repos.map((r) => (
              <Card key={repoFull(r)} className="px-4 py-3">
                <a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm font-semibold">{repoFull(r)}</a>
                {r.description && <p className="mt-0.5 truncate text-xs text-[#7d8590]">{r.description}</p>}
                <p className="mt-1 text-xs text-[#7d8590]">
                  {r.visibility ?? (r.private ? 'Private' : 'Public')} · {starCount(r)} stars · updated {timeAgo(r.updated_at)}
                </p>
              </Card>
            ))}
          </ul>
          <Card className="mt-4 p-4">
            <h3 className="text-sm font-semibold">Explore</h3>
            <p className="mt-1 text-xs text-[#7d8590]">Trending repositories and topics across this instance.</p>
            <a href="#/explore" className="mt-2 inline-block text-sm">Browse trending →</a>
          </Card>
        </div>
      </div>
    </div>
  );
}
