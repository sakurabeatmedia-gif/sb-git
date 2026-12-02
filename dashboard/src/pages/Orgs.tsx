import { useState } from 'react';
import { api, getStoredUser, goLogin, listOf, orgViewerRole, repoFull, repoName, repoOwner, type Org, type Repo, type User } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Textarea, timeAgo } from '../components/ui';
import { navigate, repoUrl } from '../lib/router';
import { OrgProjectsPage } from './Projects';

export function OrgsListPage() {
  // The API contract has no "list my organizations" endpoint (only create,
  // GET /orgs/:slug, members, teams, audit log), so this page does not
  // invent a list. It points at what exists.
  return (
    <div>
      <PageTitle title="Your organizations" subtitle="Organizations you belong to" actions={<Button onClick={() => navigate('#/new-org')}>New organization</Button>} />
      <Card className="p-5">
        <p className="text-sm text-[#e6edf3]">There is no list-organizations endpoint in the API yet.</p>
        <p className="mt-1 text-sm text-[#7d8590]">
          The backend exposes create organization, organization profile, members, teams and the audit log — but not a "list my organizations" call.
          Open an organization directly by its name (<code className="text-xs">#/orgs/&lt;name&gt;</code>) or create a new one.
        </p>
      </Card>
    </div>
  );
}

export function NewOrgPage() {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api<{ org?: { slug?: string; name?: string } }>('/api/v1/orgs', { body: { slug, name, description } });
      navigate(`#/orgs/${r.org?.slug ?? slug}`);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  return (
    <div className="max-w-2xl">
      <PageTitle title="Create an organization" subtitle="Organizations group repositories, teams and members under one name." />
      <Card className="p-5">
        <form onSubmit={submit} className="space-y-4">
          <label className="block text-sm"><span className="mb-1 block">Organization slug *</span><Input value={slug} onChange={(e) => setSlug(e.target.value)} required pattern="[a-z0-9-]+" title="Lowercase letters, digits and hyphens" placeholder="my-org" /></label>
          <label className="block text-sm"><span className="mb-1 block">Display name *</span><Input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label className="block text-sm"><span className="mb-1 block">Description</span><Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} /></label>
          {error && <p className="text-sm text-[#f85149]">{error}</p>}
          <Button type="submit" variant="success" disabled={busy}>{busy ? 'Creating…' : 'Create organization'}</Button>
        </form>
      </Card>
    </div>
  );
}

export function OrgPage({ org, page }: { org: string; page: string }) {
  const me = getStoredUser();
  const [invite, setInvite] = useState('');
  const [teamName, setTeamName] = useState('');
  const [msg, setMsg] = useState('');
  const detail = useApi(() => api<Record<string, unknown>>(`/api/v1/orgs/${org}`), [org]);
  const repos = useApi(() => api<Record<string, unknown>>(`/api/v1/repos?owner=${encodeURIComponent(org)}&sort=updated`), [org]);
  const members = useApi(() => api<Record<string, unknown>>(`/api/v1/orgs/${org}/members`), [org]);
  const teams = useApi(() => api<Record<string, unknown>>(`/api/v1/orgs/${org}/teams`), [org]);
  const audit = useApi(() => api<Record<string, unknown>>(`/api/v1/orgs/${org}/audit-log`), [org]);
  // GET /orgs/:slug wraps the row: {org: {...}, members, repos}
  const o = ((detail.data as { org?: Org } | null)?.org ?? detail.data) as Org | null;
  const repoList = listOf<Repo>(repos.data);
  const memberList = listOf<User & { role?: string }>(members.data);
  const teamList = listOf<{ id: string | number; name: string; description?: string; members?: number }>(teams.data);
  const auditList = listOf<{ id: string | number; action?: string; actor?: string; created_at?: string; details?: string }>(audit.data);
  // Peran viewer: 'owner' org -> Admin (bisa undang/hapus anggota, kelola
  // tim, lihat audit & settings); 'member' -> hanya baca + keluar.
  // viewer_role dari backend dipakai bila ada (lihat api.ts).
  const orgRole = orgViewerRole(detail.data, me);
  const isMember = orgRole !== null;
  const canManage = orgRole === 'Admin';

  async function inviteMember(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/orgs/${org}/members`, { body: { username: invite, role: 'member' } });
      setInvite('');
      members.reload();
      setMsg('Member invited.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function createTeam(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/orgs/${org}/teams`, { body: { name: teamName } });
      setTeamName('');
      teams.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function removeMember(username: string) {
    if (!window.confirm(`Remove ${username} from ${org}?`)) return;
    try {
      await api(`/api/v1/orgs/${org}/members/${encodeURIComponent(username)}`, { method: 'DELETE' });
      members.reload();
      setMsg(`${username} removed from the organization.`);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function leaveOrg() {
    if (!window.confirm(`Leave organization ${org}? You will lose access to its private repositories.`)) return;
    try {
      // Endpoint baru ronde 4 (pekerja backend): DELETE /orgs/:slug/members/me.
      await api(`/api/v1/orgs/${org}/members/me`, { method: 'DELETE' });
      navigate('#/orgs');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (detail.loading) return <Loading />;
  if (detail.error) return <ErrorBox err={detail.error} onRetry={detail.reload} />;
  if (!o) return <Empty title="Organization not found" />;

  // Tab mengikuti peran — seperti GitHub, anon/pembaca tidak pernah
  // melihat People/Teams/Audit log/Settings yang bukan haknya.
  const tabs = [
    { key: 'overview', label: 'Overview' },
    { key: 'repositories', label: 'Repositories' },
    ...(isMember ? [{ key: 'projects', label: 'Projects' }] : []),
    ...(isMember ? [{ key: 'people', label: 'People' }] : []),
    ...(isMember ? [{ key: 'teams', label: 'Teams' }] : []),
    ...(canManage ? [{ key: 'audit', label: 'Audit log' }] : []),
    ...(canManage ? [{ key: 'settings', label: 'Settings' }] : []),
  ];
  // URL langsung ke tab yang bukan hak viewer: jelaskan, jangan render kosong.
  const tabDenied = (page === 'people' || page === 'teams' || page === 'projects') ? !isMember : (page === 'audit' || page === 'settings') ? !canManage : false;

  return (
    <div>
      <PageTitle title={o.name ?? org} subtitle={o.description ?? `Organization · ${o.members_count ?? memberList.length} members · ${o.repos_count ?? repoList.length} repositories`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="mb-4 flex gap-1 border-b border-[#30363d]">
        {tabs.map((t) => (
          <a key={t.key} href={`#/orgs/${org}${t.key === 'overview' ? '' : `/${t.key}`}`} className={`px-3 py-2 text-sm ${page === t.key ? 'border-b-2 border-[#f778ba] font-semibold' : 'text-[#7d8590]'}`}>{t.label}</a>
        ))}
      </div>
      {tabDenied && (
        <Card className="max-w-2xl p-5">
          {!me ? (
            <p className="text-sm">This page is only visible to members of this organization. <Button className="ml-2" onClick={goLogin}>Sign in</Button></p>
          ) : (
            <p className="text-sm">You do not have access to this page — only organization {page === 'audit' || page === 'settings' ? 'owners' : 'members'} can view it.</p>
          )}
        </Card>
      )}
      {!tabDenied && page === 'overview' && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="p-4">
            <h2 className="mb-2 text-sm font-semibold">Top repositories</h2>
            <ul className="space-y-2">
              {repoList.slice(0, 5).map((r) => (
                <li key={repoFull(r)}><a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm">{repoFull(r)}</a></li>
              ))}
              {repoList.length === 0 && <li className="text-sm text-[#7d8590]">No repositories yet.</li>}
            </ul>
          </Card>
          <Card className="p-4">
            <h2 className="mb-2 text-sm font-semibold">Members</h2>
            <ul className="space-y-1">
              {memberList.slice(0, 10).map((m) => <li key={m.username}><a href={`#/${m.username}`} className="text-sm">{m.username}</a></li>)}
              {memberList.length === 0 && <li className="text-sm text-[#7d8590]">No members listed.</li>}
            </ul>
          </Card>
        </div>
      )}
      {!tabDenied && page === 'repositories' && (
        <ul className="space-y-2">
          {repoList.map((r) => (
            <Card key={repoFull(r)} className="px-4 py-3">
              <a href={repoUrl(repoOwner(r), repoName(r))} className="text-sm font-semibold">{repoFull(r)}</a>
              {r.description && <p className="mt-0.5 text-sm text-[#7d8590]">{r.description}</p>}
            </Card>
          ))}
          {repoList.length === 0 && <Empty title="No repositories in this organization yet" />}
        </ul>
      )}
      {!tabDenied && page === 'projects' && <OrgProjectsPage org={org} />}
      {!tabDenied && page === 'people' && (
        <Card className="max-w-2xl p-5">
          <h2 className="mb-2 text-base font-semibold">People</h2>
          <ul className="space-y-2">
            {memberList.map((m) => (
              <li key={m.username} className="flex items-center justify-between gap-2 text-sm">
                <span>
                  <a href={`#/${m.username}`}>{m.username}</a>
                  <span className="ml-2 text-xs text-[#7d8590]">{m.role ?? ''}{m.created_at ? ` · ${timeAgo(m.created_at)}` : ''}</span>
                </span>
                {me?.username === m.username ? (
                  <Button variant="ghost" onClick={leaveOrg}>Leave</Button>
                ) : canManage ? (
                  <Button variant="ghost" onClick={() => void removeMember(m.username)}>Remove</Button>
                ) : null}
              </li>
            ))}
            {memberList.length === 0 && <li className="text-sm text-[#7d8590]">No members yet.</li>}
          </ul>
          {canManage && (
            <form onSubmit={inviteMember} className="mt-4 flex gap-2">
              <Input placeholder="Username to invite" value={invite} onChange={(e) => setInvite(e.target.value)} required />
              <Button type="submit">Invite member</Button>
            </form>
          )}
        </Card>
      )}
      {!tabDenied && page === 'teams' && (
        <Card className="max-w-2xl p-5">
          <h2 className="mb-2 text-base font-semibold">Teams</h2>
          <ul className="space-y-2">
            {teamList.map((t) => (
              <li key={String(t.id)} className="text-sm">{t.name} <span className="text-xs text-[#7d8590]">{t.description ?? ''} · {t.members ?? 0} members</span></li>
            ))}
            {teamList.length === 0 && <li className="text-sm text-[#7d8590]">No teams yet.</li>}
          </ul>
          {canManage && (
            <form onSubmit={createTeam} className="mt-4 flex gap-2">
              <Input placeholder="Team name" value={teamName} onChange={(e) => setTeamName(e.target.value)} required />
              <Button type="submit">Create team</Button>
            </form>
          )}
        </Card>
      )}
      {!tabDenied && page === 'audit' && (
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Audit log</h2>
          {audit.loading && <Loading />}
          {audit.error && <ErrorBox err={audit.error} onRetry={audit.reload} />}
          <ul className="space-y-1">
            {auditList.map((a) => (
              <li key={String(a.id)} className="text-sm">{a.action ?? ''} <span className="text-xs text-[#7d8590]">by {a.actor ?? ''} · {timeAgo(a.created_at)}</span></li>
            ))}
            {auditList.length === 0 && !audit.loading && !audit.error && <li className="text-sm text-[#7d8590]">No audit events recorded.</li>}
          </ul>
        </Card>
      )}
      {!tabDenied && page === 'settings' && <OrgSettings org={org} detail={o} />}
    </div>
  );
}

function OrgSettings({ org, detail }: { org: string; detail: Org }) {
  const [description, setDescription] = useState(detail.description ?? '');
  const [msg, setMsg] = useState('');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/orgs/${org}`, { method: 'PATCH', body: { description } });
      setMsg('Organization settings saved.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function del() {
    if (!window.confirm(`Delete organization ${org}? This cannot be undone.`)) return;
    try {
      await api(`/api/v1/orgs/${org}`, { method: 'DELETE' });
      navigate('#/');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <form onSubmit={save} className="space-y-3">
        <label className="block text-sm"><span className="mb-1 block">Description</span><Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} /></label>
        <Button type="submit" variant="success">Save</Button>
      </form>
      <div className="mt-6 border-t border-[#30363d] pt-4">
        <Button variant="danger" onClick={del}>Delete organization</Button>
      </div>
      {msg && <p className="mt-2 text-sm text-[#7d8590]">{msg}</p>}
    </Card>
  );
}
