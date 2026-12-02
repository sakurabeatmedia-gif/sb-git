import { useState } from 'react';
import { api, ApiError, getStoredUser, goLogin, listOf, repoFull, repoName, repoOwner, starCount, unwrap, type Repo, type User } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Loading, PageTitle, timeAgo } from '../components/ui';
import { repoUrl } from '../lib/router';
import { OrgPage } from './Orgs';
import { UserProjectsPage } from './Projects';

export default function ProfilePage({ username, tab }: { username: string; tab: string }) {
  const me = getStoredUser();
  const [following, setFollowing] = useState<boolean | null>(null);
  const [msg, setMsg] = useState('');
  const profile = useApi(() => api<Record<string, unknown>>(`/api/v1/users/${username}`), [username]);
  const repos = useApi(() => api<Record<string, unknown>>(`/api/v1/repos?owner=${encodeURIComponent(username)}&sort=updated`), [username]);
  const followers = useApi(() => api<Record<string, unknown>>(`/api/v1/users/${username}/followers`), [username]);
  const followingList = useApi(() => api<Record<string, unknown>>(`/api/v1/users/${username}/following`), [username]);
  const pinnedRes = useApi(() => api<Record<string, unknown>>(`/api/v1/users/${username}/pinned`), [username]);
  // GET /users/:username mengembalikan {user, repos, starred, ...} — unwrap.
  // (Tidak ada endpoint /users/:username/stars di backend; daftar star
  // dibaca dari payload profil yang sama.)
  const u = unwrap<User>(profile.data, 'user');
  const repoList = listOf<Repo>(repos.data);
  const pinnedList = listOf<Repo>(pinnedRes.data);
  const pinnedNames = new Set(pinnedList.map((r) => repoFull(r)));
  const isOwnProfile = me?.username === username;

  async function followToggle() {
    if (!me) { goLogin(); return; }
    try {
      if (following) await api(`/api/v1/users/${username}/follow`, { method: 'DELETE' });
      else await api(`/api/v1/users/${username}/follow`, { method: 'POST' });
      setFollowing(!following);
      profile.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  async function togglePin(r: Repo) {
    try {
      const owner = repoOwner(r);
      const name = repoName(r);
      if (pinnedNames.has(repoFull(r))) await api(`/api/v1/repos/${owner}/${name}/pin`, { method: 'DELETE' });
      else await api(`/api/v1/repos/${owner}/${name}/pin`, { method: 'POST' });
      pinnedRes.reload();
      profile.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (profile.loading) return <Loading />;
  if (profile.error) {
    // /:name adalah profil user ATAU organisasi (GitHub parity): bila
    // tidak ada user dengan nama itu, jatuhkan ke profil org sebelum
    // menyatakan "not found". Tabrakan slug user/org ditangani backend.
    if (profile.error instanceof ApiError && profile.error.status === 404) {
      return <OrgFallback slug={username} />;
    }
    return <ErrorBox err={profile.error} onRetry={profile.reload} />;
  }
  if (!u) return <Empty title="User not found" />;

  const tabs = [
    { key: 'overview', label: 'Overview' },
    { key: 'repositories', label: 'Repositories' },
    { key: 'projects', label: 'Projects' },
    { key: 'stars', label: 'Stars' },
    { key: 'followers', label: 'Followers' },
    { key: 'following', label: 'Following' },
  ];

  return (
    <div>
      <div className="grid gap-6 lg:grid-cols-3">
        <div>
          <Card className="p-5">
            <div className="flex h-20 w-20 items-center justify-center rounded-full bg-[#30363d] text-2xl font-bold">
              {u.username.slice(0, 1).toUpperCase()}
            </div>
            <h1 className="mt-3 text-xl font-semibold">{u.name ?? u.username}</h1>
            <p className="text-sm text-[#7d8590]">@{u.username}</p>
            {u.bio && <p className="mt-2 text-sm">{u.bio}</p>}
            <div className="mt-3 space-y-1 text-sm text-[#7d8590]">
              {u.company && <p>{u.company}</p>}
              {u.location && <p>{u.location}</p>}
              {u.website && <p><a href={u.website} target="_blank" rel="noreferrer">{u.website}</a></p>}
              {u.email && <p>{u.email}</p>}
            </div>
            <p className="mt-3 text-sm">
              <a href={`#/${username}?tab=followers`}>{u.followers_count ?? 0} followers</a>
              {' · '}
              <a href={`#/${username}?tab=following`}>{u.following_count ?? 0} following</a>
            </p>
            {me?.username !== username && (
              <Button className="mt-3" onClick={followToggle}>{following ? 'Unfollow' : 'Follow'}</Button>
            )}
            {msg && <p className="mt-2 text-sm text-[#f85149]">{msg}</p>}
          </Card>
          <Card className="mt-4 p-4">
            <h2 className="mb-2 text-sm font-semibold">Contribution activity</h2>
            <ContributionGraph username={username} />
          </Card>
        </div>
        <div className="lg:col-span-2">
          <PageTitle title={`${u.username}'s profile`} />
          <div className="mb-4 flex gap-1 border-b border-[#30363d]">
            {tabs.map((t) => (
              <a key={t.key} href={`#/${username}${t.key === 'overview' ? '' : `?tab=${t.key}`}`} className={`px-3 py-2 text-sm ${tab === t.key ? 'border-b-2 border-[#f778ba] font-semibold' : 'text-[#7d8590]'}`}>{t.label}</a>
            ))}
          </div>
          {tab === 'overview' && (
            <>
              <h2 className="mb-2 text-base font-semibold">Pinned repositories</h2>
              <PinnedList
                pinned={pinnedList}
                loading={pinnedRes.loading}
                error={pinnedRes.error}
                reload={pinnedRes.reload}
                showPin={isOwnProfile}
                pinnedNames={pinnedNames}
                onTogglePin={togglePin}
              />
              <h2 className="mb-2 mt-6 text-base font-semibold">Popular repositories</h2>
              <RepoList repos={repoList.slice(0, 6)} showPin={isOwnProfile} pinnedNames={pinnedNames} onTogglePin={togglePin} />
            </>
          )}
          {tab === 'repositories' && <RepoList repos={repoList} showPin={isOwnProfile} pinnedNames={pinnedNames} onTogglePin={togglePin} />}
          {tab === 'projects' && <UserProjectsPage username={username} />}
          {tab === 'stars' && <StarList data={{ starred: (profile.data as { starred?: unknown } | null)?.starred ?? [] }} loading={profile.loading} error={null} reload={profile.reload} />}
          {tab === 'followers' && <UserList data={followers.data} loading={followers.loading} error={followers.error} reload={followers.reload} empty="No followers yet." />}
          {tab === 'following' && <UserList data={followingList.data} loading={followingList.loading} error={followingList.error} reload={followingList.reload} empty="Not following anyone yet." />}
        </div>
      </div>
    </div>
  );
}

/** Bila /:name bukan user, coba sebagai organisasi. */
function OrgFallback({ slug }: { slug: string }) {
  const org = useApi(() => api<Record<string, unknown>>(`/api/v1/orgs/${encodeURIComponent(slug)}`), [slug]);
  if (org.loading) return <Loading />;
  if (org.error) {
    if (org.error instanceof ApiError && org.error.status === 404) {
      return <Empty title="Not found" hint={`No user or organization named "${slug}".`} />;
    }
    return <ErrorBox err={org.error} onRetry={org.reload} />;
  }
  if (!org.data) return <Empty title="Not found" hint={`No user or organization named "${slug}".`} />;
  return <OrgPage org={slug} page="overview" />;
}

function ContributionGraph({ username }: { username: string }) {
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/users/${username}`), [username]);
  const data = res.data as (User & { contributions?: Record<string, number> | { date: string; count: number }[] }) | null;
  if (res.loading) return <Loading />;
  if (res.error) return <p className="text-sm text-[#7d8590]">Contribution data unavailable.</p>;
  const raw = data?.contributions;
  const days: { date: string; count: number }[] = [];
  if (Array.isArray(raw)) days.push(...raw);
  else if (raw && typeof raw === 'object') {
    for (const [date, count] of Object.entries(raw)) days.push({ date, count: Number(count) });
  }
  if (days.length === 0) return <p className="text-sm text-[#7d8590]">No contribution data returned by the backend yet.</p>;
  const max = Math.max(1, ...days.map((d) => d.count));
  return (
    <div className="flex flex-wrap gap-0.5">
      {days.slice(-182).map((d) => (
        <span
          key={d.date}
          title={`${d.date}: ${d.count} contributions`}
          className="h-3 w-3 rounded-sm"
          style={{ backgroundColor: d.count === 0 ? '#21262d' : `rgba(63, 185, 80, ${0.25 + 0.75 * (d.count / max)})` }}
        />
      ))}
    </div>
  );
}

function PinnedList({ pinned, loading, error, reload, showPin, pinnedNames, onTogglePin }: {
  pinned: Repo[];
  loading: boolean;
  error: unknown;
  reload: () => void;
  showPin?: boolean;
  pinnedNames?: Set<string>;
  onTogglePin?: (r: Repo) => void;
}) {
  if (loading) return <Loading />;
  if (error) return <ErrorBox err={error} onRetry={reload} />;
  const list = pinned.slice(0, 6);
  if (list.length === 0) return <p className="text-sm text-[#7d8590]">No pinned repositories.</p>;
  return <RepoList repos={list} showPin={showPin} pinnedNames={pinnedNames} onTogglePin={onTogglePin} />;
}

function RepoList({ repos, showPin, pinnedNames, onTogglePin }: {
  repos: Repo[];
  showPin?: boolean;
  pinnedNames?: Set<string>;
  onTogglePin?: (r: Repo) => void;
}) {
  if (repos.length === 0) return <Empty title="No repositories" />;
  return (
    <ul className="space-y-2">
      {repos.map((r) => (
        <Card key={repoFull(r)} className="px-4 py-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm font-semibold">{repoFull(r)}</a>
              {r.description && <p className="mt-0.5 text-sm text-[#7d8590]">{r.description}</p>}
              <p className="mt-1 text-xs text-[#7d8590]">{starCount(r)} stars · updated {timeAgo(r.updated_at)}</p>
            </div>
            {showPin && onTogglePin && (
              <Button onClick={() => onTogglePin(r)}>{pinnedNames?.has(repoFull(r)) ? 'Unpin' : 'Pin'}</Button>
            )}
          </div>
        </Card>
      ))}
    </ul>
  );
}

function StarList({ data, loading, error, reload }: { data: unknown; loading: boolean; error: unknown; reload: () => void }) {
  if (loading) return <Loading />;
  if (error) return <ErrorBox err={error} onRetry={reload} />;
  return <RepoList repos={listOf<Repo>(data)} />;
}

function UserList({ data, loading, error, reload, empty }: { data: unknown; loading: boolean; error: unknown; reload: () => void; empty: string }) {
  if (loading) return <Loading />;
  if (error) return <ErrorBox err={error} onRetry={reload} />;
  const users = listOf<User>(data);
  if (users.length === 0) return <Empty title={empty} />;
  return (
    <ul className="space-y-2">
      {users.map((u) => (
        <Card key={u.username} className="px-4 py-3">
          <a href={`#/${u.username}`} className="text-sm font-semibold">{u.username}</a>
          {u.bio && <p className="mt-0.5 text-sm text-[#7d8590]">{u.bio}</p>}
        </Card>
      ))}
    </ul>
  );
}
