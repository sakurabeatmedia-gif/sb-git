import { api, listOf } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Card, Empty, ErrorBox, Loading, PageTitle } from '../components/ui';

function Bar({ label, value, max }: { label: string; value: number; max: number }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="w-28 shrink-0 truncate text-xs text-[#7d8590]">{label}</span>
      <div className="h-3 flex-1 overflow-hidden rounded bg-[#21262d]">
        <div className="h-full bg-[#58a6ff]" style={{ width: `${pct}%` }} />
      </div>
      <span className="w-12 text-right text-xs">{value}</span>
    </div>
  );
}

export function InsightsPage({ owner, repo }: { owner: string; repo: string }) {
  const pulse = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/pulse`));
  const contributors = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/contributors`));
  const commits = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/commits`));
  const frequency = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/frequency`));
  const traffic = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/traffic`));
  const network = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/network`));
  const community = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/insights/community`));

  const contribList = listOf<{ author?: string; name?: string; commits?: number; count?: number }>(contributors.data);
  const maxCommits = Math.max(1, ...contribList.map((c) => c.commits ?? c.count ?? 0));
  const commitWeeks = listOf<{ week?: string; week_start?: string; commits?: number; count?: number; additions?: number; deletions?: number }>(commits.data);
  const maxWeek = Math.max(1, ...commitWeeks.map((w) => w.commits ?? w.count ?? 0));

  return (
    <div>
      <PageTitle title="Insights" subtitle={`${owner}/${repo} — computed from git log and the request log, nothing invented`} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Pulse</h2>
          {pulse.loading && <Loading />}
          {pulse.error && <ErrorBox err={pulse.error} onRetry={pulse.reload} />}
          {pulse.data && <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(pulse.data, null, 2)}</pre>}
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Contributors</h2>
          {contributors.loading && <Loading />}
          {contributors.error && <ErrorBox err={contributors.error} onRetry={contributors.reload} />}
          <div className="space-y-2">
            {contribList.map((c, i) => (
              <Bar key={i} label={c.author ?? c.name ?? `Contributor ${i + 1}`} value={c.commits ?? c.count ?? 0} max={maxCommits} />
            ))}
            {contribList.length === 0 && !contributors.loading && !contributors.error && <Empty title="No contributors yet" />}
          </div>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Commits per week</h2>
          {commits.loading && <Loading />}
          {commits.error && <ErrorBox err={commits.error} onRetry={commits.reload} />}
          <div className="space-y-2">
            {commitWeeks.map((w, i) => (
              <Bar key={i} label={(w.week ?? w.week_start ?? `Week ${i + 1}`).slice(0, 10)} value={w.commits ?? w.count ?? 0} max={maxWeek} />
            ))}
            {commitWeeks.length === 0 && !commits.loading && !commits.error && <p className="text-sm text-[#7d8590]">No weekly data returned.</p>}
          </div>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Code frequency (+/- lines)</h2>
          {frequency.loading && <Loading />}
          {frequency.error && <ErrorBox err={frequency.error} onRetry={frequency.reload} />}
          {frequency.data && <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(frequency.data, null, 2)}</pre>}
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Traffic (last 14 days)</h2>
          {traffic.loading && <Loading />}
          {traffic.error && <ErrorBox err={traffic.error} onRetry={traffic.reload} />}
          {traffic.data && <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(traffic.data, null, 2)}</pre>}
          <p className="mt-2 text-xs text-[#7d8590]">Views and clones counted from this server's request log only.</p>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Network / fork graph</h2>
          {network.loading && <Loading />}
          {network.error && <ErrorBox err={network.error} onRetry={network.reload} />}
          {network.data && <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(network.data, null, 2)}</pre>}
        </Card>
        <Card className="p-4 lg:col-span-2">
          <h2 className="mb-2 text-sm font-semibold">Community checklist</h2>
          {community.loading && <Loading />}
          {community.error && <ErrorBox err={community.error} onRetry={community.reload} />}
          {community.data && <pre className="whitespace-pre-wrap text-xs">{JSON.stringify(community.data, null, 2)}</pre>}
          <p className="mt-2 text-xs text-[#7d8590]">Presence of README, licence, code of conduct, contributing guide and issue/PR templates.</p>
        </Card>
      </div>
    </div>
  );
}
