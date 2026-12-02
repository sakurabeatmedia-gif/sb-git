import { useEffect, useState } from 'react';
import { api, listOf, unwrapRepo, type Repo } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Badge, Button, Card, ErrorBox, Input, Loading, PageTitle, Select, Textarea } from '../components/ui';
import { navigate } from '../lib/router';
import { SecretsVariablesPage } from './Actions';

type Section = 'general' | 'access' | 'branches' | 'webhooks' | 'secrets' | 'actions' | 'pages' | 'danger';

export default function RepoSettingsPage({ owner, repo, section }: { owner: string; repo: string; section?: string }) {
  const active = (section as Section) || 'general';
  const detail = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}`));
  // Detail repo terbungkus { repo: {...} } — unwrap dulu (lihat api.ts).
  const r = unwrapRepo(detail.data);
  const tabs: { key: Section; label: string }[] = [
    { key: 'general', label: 'General' },
    { key: 'access', label: 'Access' },
    { key: 'branches', label: 'Branches' },
    { key: 'webhooks', label: 'Webhooks' },
    { key: 'secrets', label: 'Secrets & variables' },
    { key: 'actions', label: 'Actions' },
    { key: 'pages', label: 'Pages' },
    { key: 'danger', label: 'Danger zone' },
  ];
  return (
    <div>
      <PageTitle title="Settings" subtitle={`${owner}/${repo}`} />
      <div className="mb-4 flex gap-1 overflow-x-auto border-b border-[#30363d]">
        {tabs.map((t) => (
          <a key={t.key} href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/${t.key === 'general' ? '' : t.key}`} className={`whitespace-nowrap px-3 py-2 text-sm ${active === t.key ? 'border-b-2 border-[#f778ba] font-semibold text-[#e6edf3]' : 'text-[#7d8590] hover:text-[#e6edf3]'}`}>
            {t.label}
          </a>
        ))}
      </div>
      {detail.loading && <Loading />}
      {detail.error && <ErrorBox err={detail.error} onRetry={detail.reload} />}
      {r && active === 'general' && <GeneralSection owner={owner} repo={repo} repoData={r} reload={detail.reload} />}
      {active === 'access' && <AccessSection owner={owner} repo={repo} />}
      {active === 'branches' && <BranchesSection owner={owner} repo={repo} />}
      {active === 'webhooks' && <WebhooksSection owner={owner} repo={repo} />}
      {active === 'secrets' && <SecretsVariablesPage owner={owner} repo={repo} />}
      {active === 'actions' && <ActionsSettingsSection owner={owner} repo={repo} />}
      {active === 'pages' && <PagesSection owner={owner} repo={repo} />}
      {active === 'danger' && <DangerSection owner={owner} repo={repo} repoData={r} />}
    </div>
  );
}

function GeneralSection({ owner, repo, repoData, reload }: { owner: string; repo: string; repoData: Repo; reload: () => void }) {
  const [description, setDescription] = useState(repoData.description ?? '');
  const [website, setWebsite] = useState(repoData.website ?? repoData.homepage ?? '');
  const [topics, setTopics] = useState((repoData.topics ?? []).join(', '));
  const [visibility, setVisibility] = useState<string>(repoData.visibility ?? (repoData.private ? 'private' : 'public'));
  const [defaultBranch, setDefaultBranch] = useState(repoData.default_branch ?? 'main');
  // R-7 (parity/repo): tandai repo sebagai template.
  const [isTemplate, setIsTemplate] = useState(repoData.is_template ?? false);
  const [msg, setMsg] = useState('');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}`, {
        method: 'PATCH',
        body: {
          description, website,
          topics: topics.split(',').map((t) => t.trim()).filter(Boolean),
          visibility, default_branch: defaultBranch,
          is_template: isTemplate,
        },
      });
      setMsg('Settings saved.');
      reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <form onSubmit={save} className="space-y-4">
        <label className="block text-sm"><span className="mb-1 block">Description</span><Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} /></label>
        <label className="block text-sm"><span className="mb-1 block">Website</span><Input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://example.com" /></label>
        <label className="block text-sm"><span className="mb-1 block">Topics (comma-separated)</span><Input value={topics} onChange={(e) => setTopics(e.target.value)} placeholder="typescript, git, self-hosted" /></label>
        <label className="block text-sm"><span className="mb-1 block">Visibility</span>
          <Select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
            <option value="public">Public</option><option value="private">Private</option>
          </Select>
        </label>
        <label className="block text-sm"><span className="mb-1 block">Default branch</span><Input value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)} /></label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={isTemplate} onChange={(e) => setIsTemplate(e.target.checked)} className="mt-0.5" />
          <span>Template repository
            <span className="block text-xs text-[#7d8590]">Other users can create a new repository from this one (“Use this template”). The new repository starts with the template&apos;s files in a single first commit, without its history.</span>
          </span>
        </label>
        {msg && <p className="text-sm text-[#7d8590]">{msg}</p>}
        <Button type="submit" variant="success">Save changes</Button>
      </form>
      <div className="mt-6 border-t border-[#30363d] pt-4">
        <h3 className="text-sm font-semibold">Features</h3>
        <p className="mt-1 text-sm text-[#7d8590]">Issues, Projects, Wiki and Discussions toggles are part of the repository features settings. If the backend does not expose them yet, this section reports that instead of pretending.</p>
        <FeaturesSection owner={owner} repo={repo} />
      </div>
    </Card>
  );
}

function FeaturesSection({ owner, repo }: { owner: string; repo: string }) {
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/features`));
  if (res.loading) return <Loading />;
  if (res.error) return <p className="mt-1 text-sm text-[#7d8590]">Feature toggles not available from the backend yet.</p>;
  return <pre className="mt-2 whitespace-pre-wrap text-xs">{JSON.stringify(res.data, null, 2)}</pre>;
}

const ROLES = ['Read', 'Triage', 'Write', 'Maintain', 'Admin'];

function AccessSection({ owner, repo }: { owner: string; repo: string }) {
  const [username, setUsername] = useState('');
  const [role, setRole] = useState('Write');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/collaborators`));
  const collabs = listOf<{ username: string; role?: string }>(res.data);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/collaborators`, { body: { username, role } });
      setUsername('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(username: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/collaborators/${encodeURIComponent(username)}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Collaborators</h2>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-2">
        {collabs.map((c) => (
          <li key={c.username} className="flex items-center justify-between text-sm">
            <span><a href={`#/${c.username}`}>{c.username}</a> <span className="text-[#7d8590]">· {c.role ?? ''}</span></span>
            <Button variant="ghost" onClick={() => remove(c.username)}>Remove</Button>
          </li>
        ))}
        {collabs.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No collaborators yet.</li>}
      </ul>
      <form onSubmit={add} className="mt-4 flex flex-wrap gap-2">
        <Input placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)} required className="max-w-48" />
        <Select value={role} onChange={(e) => setRole(e.target.value)}>{ROLES.map((r) => <option key={r} value={r}>{r}</option>)}</Select>
        <Button type="submit">Add collaborator</Button>
      </form>
      {msg && <p className="mt-2 text-sm text-[#f85149]">{msg}</p>}
      <p className="mt-3 text-xs text-[#7d8590]">Roles: Read (pull only), Triage (manage issues), Write (push), Maintain (manage settings), Admin (full control). Roles are enforced on git push and API access.</p>
    </Card>
  );
}

function BranchesSection({ owner, repo }: { owner: string; repo: string }) {
  const [branch, setBranch] = useState('main');
  const [requireReviews, setRequireReviews] = useState(true);
  const [requireChecks, setRequireChecks] = useState(false);
  const [blockForce, setBlockForce] = useState(true);
  const [blockDelete, setBlockDelete] = useState(true);
  const [requireResolution, setRequireResolution] = useState(false);
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/branches/${encodeURIComponent(branch)}/protection`), [branch]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/branches/${encodeURIComponent(branch)}/protection`, {
        body: {
          require_reviews: requireReviews, require_status_checks: requireChecks,
          block_force_push: blockForce, block_deletion: blockDelete,
          require_conversation_resolution: requireResolution,
        },
      });
      setMsg('Branch protection saved.');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove() {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/branches/${encodeURIComponent(branch)}/protection`, { method: 'DELETE' });
      setMsg('Branch protection removed.');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Branch protection</h2>
      <form onSubmit={save} className="space-y-3">
        <label className="block text-sm"><span className="mb-1 block">Branch</span><Input value={branch} onChange={(e) => setBranch(e.target.value)} /></label>
        {res.data && <pre className="whitespace-pre-wrap rounded bg-[#0d1117] p-2 text-xs">{JSON.stringify(res.data, null, 2)}</pre>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={requireReviews} onChange={(e) => setRequireReviews(e.target.checked)} /> Require pull request reviews before merging</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={requireChecks} onChange={(e) => setRequireChecks(e.target.checked)} /> Require status checks to pass before merging</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={requireResolution} onChange={(e) => setRequireResolution(e.target.checked)} /> Require conversation resolution before merging</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={blockForce} onChange={(e) => setBlockForce(e.target.checked)} /> Block force pushes</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={blockDelete} onChange={(e) => setBlockDelete(e.target.checked)} /> Block branch deletion</label>
        {msg && <p className="text-sm text-[#7d8590]">{msg}</p>}
        <div className="flex gap-2">
          <Button type="submit" variant="success">Save protection</Button>
          <Button onClick={remove} variant="danger">Remove protection</Button>
        </div>
      </form>
      <p className="mt-3 text-xs text-[#7d8590]">Protected branches reject force-pushes and deletions on git push, and failing required status checks block pull request merges.</p>
    </Card>
  );
}

const WEBHOOK_EVENTS = ['push', 'pull_request', 'issues', 'release', 'workflow_run', '*'];

function WebhooksSection({ owner, repo }: { owner: string; repo: string }) {
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<string[]>(['push']);
  const [msg, setMsg] = useState('');
  const [deliveries, setDeliveries] = useState<Record<string, unknown[]>>({});
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/webhooks`));
  const hooks = listOf<{ id: string | number; url: string; events?: string[]; active?: boolean }>(res.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/webhooks`, { body: { url, secret, events } });
      setUrl(''); setSecret('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(id: string | number) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/webhooks/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function ping(id: string | number) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/webhooks/${id}/ping`, { method: 'POST' });
      setMsg('Ping sent — check deliveries below.');
      loadDeliveries(id);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function loadDeliveries(id: string | number) {
    try {
      const d = await api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/webhooks/${id}/deliveries`);
      setDeliveries((prev) => ({ ...prev, [String(id)]: listOf(d) }));
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <Card className="max-w-3xl p-5">
      <h2 className="mb-2 text-base font-semibold">Webhooks</h2>
      <p className="mb-3 text-sm text-[#7d8590]">Deliveries are POSTed as JSON with an X-Hub-Signature-256 HMAC when a secret is set.</p>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-3">
        {hooks.map((h) => (
          <li key={String(h.id)} className="rounded-md border border-[#30363d] p-3 text-sm">
            <p className="break-all font-mono text-xs">{h.url}</p>
            <p className="mt-1 text-xs text-[#7d8590]">Events: {(h.events ?? []).join(', ') || 'all'} · {h.active === false ? 'Inactive' : 'Active'}</p>
            <div className="mt-2 flex gap-2">
              <Button onClick={() => ping(h.id)}>Ping</Button>
              <Button onClick={() => loadDeliveries(h.id)}>Deliveries</Button>
              <Button variant="danger" onClick={() => remove(h.id)}>Delete</Button>
            </div>
            {deliveries[String(h.id)] && (
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[#0d1117] p-2 text-xs">{JSON.stringify(deliveries[String(h.id)], null, 2)}</pre>
            )}
          </li>
        ))}
        {hooks.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No webhooks yet.</li>}
      </ul>
      <form onSubmit={create} className="mt-4 space-y-3">
        <label className="block text-sm"><span className="mb-1 block">Payload URL *</span><Input value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://example.com/hook" /></label>
        <label className="block text-sm"><span className="mb-1 block">Secret (optional, HMAC)</span><Input value={secret} onChange={(e) => setSecret(e.target.value)} type="password" /></label>
        <fieldset className="text-sm">
          <legend className="mb-1">Events</legend>
          {WEBHOOK_EVENTS.map((ev) => (
            <label key={ev} className="mr-3">
              <input type="checkbox" checked={events.includes(ev)} onChange={(e) => setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))} /> {ev === '*' ? 'Send everything' : ev}
            </label>
          ))}
        </fieldset>
        {msg && <p className="text-sm text-[#7d8590]">{msg}</p>}
        <Button type="submit" variant="success">Add webhook</Button>
      </form>
    </Card>
  );
}

function ActionsSettingsSection({ owner, repo }: { owner: string; repo: string }) {
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/settings/actions`));
  async function save(permissions: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/settings/actions`, { method: 'PATCH', body: { permissions } });
      setMsg('Actions permissions saved.');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Actions permissions</h2>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      {res.data && <pre className="mb-3 whitespace-pre-wrap rounded bg-[#0d1117] p-2 text-xs">{JSON.stringify(res.data, null, 2)}</pre>}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => save('all')}>Allow all actions</Button>
        <Button onClick={() => save('local')}>Allow local actions only</Button>
        <Button onClick={() => save('none')}>Disable Actions</Button>
      </div>
      {msg && <p className="mt-2 text-sm text-[#7d8590]">{msg}</p>}
      <p className="mt-3 text-xs text-[#7d8590]">Runs execute on the local runner (npm run runner on the server). There is no cloud runner fleet.</p>
      <h3 className="mt-4 text-sm font-semibold">Environments</h3>
      <EnvironmentsSection owner={owner} repo={repo} />
    </Card>
  );
}

function EnvironmentsSection({ owner, repo }: { owner: string; repo: string }) {
  const [name, setName] = useState('');
  const [reviewers, setReviewers] = useState('');
  const [wait, setWait] = useState('0');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/environments`));
  const envs = listOf<{ id: string | number; name: string; required_reviewers?: string[]; wait_timer_seconds?: number }>(res.data);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/actions/environments`, {
        body: { name, required_reviewers: reviewers.split(',').map((s) => s.trim()).filter(Boolean), wait_timer_seconds: Number(wait) },
      });
      setName(''); setReviewers(''); setWait('0');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <div className="mt-2">
      {res.loading && <Loading />}
      {res.error && <p className="text-sm text-[#7d8590]">Environments unavailable from the backend yet.</p>}
      <ul className="space-y-1">
        {envs.map((e) => (
          <li key={String(e.id)} className="text-sm">{e.name} <span className="text-xs text-[#7d8590]">reviewers: {(e.required_reviewers ?? []).join(', ') || 'none'} · wait: {e.wait_timer_seconds ?? 0}s</span></li>
        ))}
      </ul>
      <form onSubmit={create} className="mt-3 flex flex-wrap gap-2">
        <Input placeholder="Environment name" value={name} onChange={(e) => setName(e.target.value)} required className="max-w-40" />
        <Input placeholder="Required reviewers (comma-separated)" value={reviewers} onChange={(e) => setReviewers(e.target.value)} className="max-w-64" />
        <Input placeholder="Wait timer (s)" value={wait} onChange={(e) => setWait(e.target.value)} className="max-w-28" />
        <Button type="submit">Add environment</Button>
      </form>
      {msg && <p className="mt-1 text-sm text-[#f85149]">{msg}</p>}
    </div>
  );
}

type PagesSource = 'gh-pages' | 'docs';
// Raw status values the API may return: the original contract used
// pending/verified/active; the automatic-provisioning flow expands that to
// unverified / waiting-for-certificate / active / failed (+ reason).
type DomainStatus = 'pending' | 'verified' | 'active' | 'unverified' | 'waiting_certificate' | 'certificate_pending' | 'failed';

interface CustomDomain {
  domain: string;
  status: DomainStatus;
  reason?: string;
  created_at?: string;
}

interface PagesSettings {
  enabled: boolean;
  source: PagesSource;
  custom_domains: CustomDomain[];
}

interface DomainVerification {
  method?: string;
  instructions?: string | string[];
  /** CNAME target the system asks the domain to point at, when provided. */
  target?: string;
}

interface AddDomainResponse {
  domain: string;
  status: DomainStatus;
  reason?: string;
  verification?: DomainVerification;
}

/** Pemakaian hostname Cloudflare gratis (dari respons endpoint daftar
 * domain — field `cloudflare_usage`; lihat backend routes/domains.ts).
 * Slot Railway dibaca dari `railway_slots_remaining` /
 * `railway_domain_limit` di respons yang sama. */
interface CloudflareUsage {
  used: number;
  limit: number;
  remaining: number;
  at_limit?: boolean;
  source?: string;
}

/** The four user-facing domain states: unverified / waiting for the
 * certificate / active / failed (with a reason). */
type DomainState = 'unverified' | 'waiting' | 'active' | 'failed';

function normalizeDomainStatus(status: string): DomainState {
  switch (status) {
    case 'active': return 'active';
    case 'failed': case 'error': return 'failed';
    case 'verified': case 'waiting_certificate': case 'certificate_pending': case 'provisioning': case 'issuing': return 'waiting';
    default: return 'unverified'; // pending, unverified, or anything unknown
  }
}

const DOMAIN_STATE_LABELS: Record<DomainState, string> = {
  unverified: 'Belum terverifikasi',
  waiting: 'Menunggu sertifikat',
  active: 'Aktif',
  failed: 'Gagal',
};

const DOMAIN_STATE_COLORS: Record<DomainState, string> = {
  unverified: '#d29922',
  waiting: '#58a6ff',
  active: '#3fb950',
  failed: '#f85149',
};

/** Hostname-safe slug for the automatic wildcard Pages address. */
function slugPart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
}

function PagesSection({ owner, repo }: { owner: string; repo: string }) {
  const base = `/api/v1/repos/${owner}/${repo}/settings`;
  const res = useApi(() => api<{ pages: PagesSettings }>(`${base}/pages`));
  const domainsRes = useApi(() => api<Record<string, unknown>>(`${base}/domains`));
  const [enabled, setEnabled] = useState(false);
  const [source, setSource] = useState<PagesSource>('gh-pages');
  const [synced, setSynced] = useState(false);
  const [newDomain, setNewDomain] = useState('');
  const [msg, setMsg] = useState('');
  const [okMsg, setOkMsg] = useState('');
  const [lastVerification, setLastVerification] = useState<{ domain: string; verification: DomainVerification } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);

  // Sync the form with the server state once the first load arrives.
  useEffect(() => {
    if (res.data?.pages && !synced) {
      setEnabled(res.data.pages.enabled);
      setSource(res.data.pages.source === 'docs' ? 'docs' : 'gh-pages');
      setSynced(true);
    }
  }, [res.data, synced]);

  // Domain list: prefer the dedicated list endpoint, fall back to the
  // custom_domains embedded in the Pages settings response.
  const domainsFromList = listOf<CustomDomain>(domainsRes.data);
  const domains = domainsFromList.length > 0
    ? domainsFromList
    : (res.data?.pages.custom_domains ?? []);

  // Pemakaian kuota domain custom — dibaca dari respons endpoint daftar
  // domain yang sama (tidak ada fetch tambahan; endpoint itu selalu ada:
  // GET /api/v1/repos/:owner/:repo/settings/domains). Cloudflare gratis
  // maks 100 hostname; Railway maks 20 slot (lihat backend).
  const cfUsage = (domainsRes.data?.cloudflare_usage ?? null) as CloudflareUsage | null;
  const railwayRemaining = typeof domainsRes.data?.railway_slots_remaining === 'number'
    ? (domainsRes.data.railway_slots_remaining as number)
    : null;
  const railwayLimit = typeof domainsRes.data?.railway_domain_limit === 'number'
    ? (domainsRes.data.railway_domain_limit as number)
    : null;

  // Automatic wildcard address: every repo gets one, no setup needed.
  // Served by the single *.pages.sbmedia.my.id certificate.
  const wildcardHost = `${slugPart(owner)}-${slugPart(repo)}.pages.sbmedia.my.id`;
  const wildcardUrl = `https://${wildcardHost}`;

  function reloadAll() {
    res.reload();
    domainsRes.reload();
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setMsg('');
    setOkMsg('');
    setSaving(true);
    try {
      await api(`${base}/pages`, { body: { enabled, source } });
      setOkMsg('Pages settings saved.');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }

  async function addDomain(e: React.FormEvent) {
    e.preventDefault();
    const domain = newDomain.trim().toLowerCase();
    if (!domain) return;
    setMsg('');
    setOkMsg('');
    setAdding(true);
    try {
      const created = await api<AddDomainResponse>(`${base}/domains`, { body: { domain } });
      setNewDomain('');
      setOkMsg(`Domain ${created.domain ?? domain} added (status: ${DOMAIN_STATE_LABELS[normalizeDomainStatus(created.status ?? 'pending')]}).`);
      if (created.verification) {
        setLastVerification({ domain: created.domain ?? domain, verification: created.verification });
      }
      reloadAll();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
    finally { setAdding(false); }
  }

  async function removeDomain(domain: string) {
    if (confirmDelete !== domain) {
      setConfirmDelete(domain);
      return;
    }
    setConfirmDelete(null);
    setMsg('');
    setOkMsg('');
    try {
      await api(`${base}/domains/${encodeURIComponent(domain)}`, { method: 'DELETE' });
      setOkMsg(`Domain ${domain} removed.`);
      reloadAll();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div className="max-w-2xl space-y-4">
      <Card className="p-5">
        <h2 className="mb-2 text-base font-semibold">Pages &amp; Domain Custom</h2>
        <p className="mb-2 text-sm text-[#7d8590]">Static site served from the gh-pages branch or the /docs folder. Every repository automatically gets its own address — no setup needed:</p>
        <p className="mb-3 text-sm">
          <a href={wildcardUrl} target="_blank" rel="noreferrer">{wildcardUrl}</a>
          <span className="text-[#7d8590]"> (also reachable at </span>
          <a href={`/pages/${owner}/${repo}/`} target="_blank" rel="noreferrer">/pages/{owner}/{repo}/</a>
          <span className="text-[#7d8590]">)</span>
        </p>
        {res.loading && <Loading />}
        {res.error && <ErrorBox err={res.error} onRetry={reloadAll} />}
        {res.data && (
          <form onSubmit={save} className="space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enable Pages for this repository
            </label>
            <label className="block text-sm">
              <span className="mb-1 block">Source</span>
              <Select value={source} onChange={(e) => setSource(e.target.value as PagesSource)}>
                <option value="gh-pages">Branch gh-pages (root)</option>
                <option value="docs">Folder /docs on the default branch</option>
              </Select>
            </label>
            <Button type="submit" variant="success" disabled={saving}>{saving ? 'Saving…' : 'Save Pages settings'}</Button>
          </form>
        )}
        {msg && <p className="mt-3 text-sm text-[#f85149]">{msg}</p>}
        {okMsg && <p className="mt-3 text-sm text-[#3fb950]">{okMsg}</p>}
      </Card>

      <Card className="p-5">
        <h3 className="mb-2 text-base font-semibold">Domain custom</h3>
        {domainsRes.loading && <Loading />}
        {domainsRes.error && !res.data?.pages.custom_domains && (
          <p className="text-sm text-[#7d8590]">Could not load the domain list ({domainsRes.error.message}). The list below comes from the Pages settings instead.</p>
        )}
        {(cfUsage || railwayRemaining !== null) && (
          <p className="mb-3 text-sm text-[#7d8590]">
            {cfUsage && (
              <span>
                {cfUsage.used}/{cfUsage.limit} hostname gratis terpakai
                {cfUsage.at_limit
                  ? ' — batas gratis tercapai. Hapus domain yang tidak dipakai untuk menambah yang baru.'
                  : ` (${cfUsage.remaining} tersisa)`}
              </span>
            )}
            {cfUsage && railwayRemaining !== null && railwayLimit !== null && <span> · </span>}
            {railwayRemaining !== null && railwayLimit !== null && (
              <span>Slot Railway: {railwayRemaining}/{railwayLimit} tersisa</span>
            )}
          </p>
        )}
        <ul className="space-y-2">
          {domains.map((d) => {
            const state = normalizeDomainStatus(d.status);
            return (
              <li key={d.domain} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#30363d] p-3 text-sm">
                <span>
                  {state === 'active' ? (
                    <a href={`https://${d.domain}`} target="_blank" rel="noreferrer" className="font-mono text-xs">{d.domain}</a>
                  ) : (
                    <span className="font-mono text-xs">{d.domain}</span>
                  )}{' '}
                  <Badge color={DOMAIN_STATE_COLORS[state]}>{DOMAIN_STATE_LABELS[state]}</Badge>
                  {state === 'failed' && d.reason && <span className="ml-2 text-xs text-[#f85149]">{d.reason}</span>}
                  {d.created_at && <span className="ml-2 text-xs text-[#7d8590]">added {d.created_at.slice(0, 10)}</span>}
                </span>
                <Button
                  variant={confirmDelete === d.domain ? 'danger' : 'ghost'}
                  onClick={() => removeDomain(d.domain)}
                >
                  {confirmDelete === d.domain ? 'Click again to confirm removal' : 'Remove'}
                </Button>
              </li>
            );
          })}
          {domains.length === 0 && !domainsRes.loading && (
            <li className="text-sm text-[#7d8590]">No custom domain yet. Add one below to serve this Pages site on your own domain.</li>
          )}
        </ul>
        <form onSubmit={addDomain} className="mt-4 flex flex-wrap gap-2">
          <Input
            placeholder="docs.example.com"
            value={newDomain}
            onChange={(e) => setNewDomain(e.target.value)}
            required
            className="max-w-64"
          />
          <Button type="submit" variant="success" disabled={adding}>{adding ? 'Adding…' : 'Add domain'}</Button>
        </form>

        {lastVerification && (
          <div className="mt-4 rounded-md border border-[#58a6ff] p-3 text-sm">
            <p className="font-semibold">Verify {lastVerification.domain}</p>
            {lastVerification.verification.method && (
              <p className="mt-1 text-xs text-[#7d8590]">Method: {lastVerification.verification.method}</p>
            )}
            {lastVerification.verification.target && (
              <p className="mt-1">Point your domain at (CNAME target): <code>{lastVerification.verification.target}</code></p>
            )}
            {typeof lastVerification.verification.instructions === 'string' && (
              <p className="mt-1 whitespace-pre-wrap">{lastVerification.verification.instructions}</p>
            )}
            {Array.isArray(lastVerification.verification.instructions) && (
              <ul className="mt-1 list-disc pl-5">
                {lastVerification.verification.instructions.map((step, i) => <li key={i}>{step}</li>)}
              </ul>
            )}
          </div>
        )}

        <div className="mt-4 rounded-md border border-[#30363d] p-3 text-sm">
          <p className="font-semibold">DNS setup</p>
          <p className="mt-1 text-[#7d8590]">
            {lastVerification
              ? 'Follow the verification instructions above when the system provides them. Otherwise, use the generic setup below.'
              : 'Point your domain at this site with a '}
            {!lastVerification && (
              <>
                <code>CNAME</code> record to <code className="text-[#e6edf3]">{wildcardHost}</code> (for example,
                host <code>docs</code> → <code className="text-[#e6edf3]">{wildcardHost}</code> for
                docs.example.com). SB Git then verifies the DNS record and issues the HTTPS certificate
                automatically — nothing needs to be added by hand anywhere else. While the certificate is
                being issued the domain shows “Menunggu sertifikat”; once it is live it shows “Aktif”.
                If verification fails it shows “Gagal” with the reason. Apex domains (example.com without
                a subdomain) cannot use CNAME — use an <code>ALIAS</code> record
                to {wildcardHost} if your provider supports it, or point a <code>www</code> subdomain instead.
              </>
            )}
          </p>
        </div>
      </Card>
    </div>
  );
}

function DangerSection({ owner, repo, repoData }: { owner: string; repo: string; repoData?: Repo | null }) {
  const [confirmName, setConfirmName] = useState('');
  const [newName, setNewName] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [msg, setMsg] = useState('');
  // R-8 (parity/repo): state arsip lokal supaya label tombol langsung
  // mencerminkan keadaan setelah toggle (endpoint PATCH {archived}
  // sudah ada di DangerSection sejak lama, tapi backend mengabaikannya
  // sebelum celah ini diperbaiki).
  const [archived, setArchived] = useState((repoData as unknown as { archived?: boolean })?.archived ?? false);
  async function rename(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}`, { method: 'PATCH', body: { name: newName } });
      navigate(`#/${owner}/${newName}`);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function transfer(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/transfer`, { body: { owner: transferTo } });
      navigate(`#/${transferTo}/${repo}`);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function archiveToggle() {
    try {
      await api(`/api/v1/repos/${owner}/${repo}`, { method: 'PATCH', body: { archived: !archived } });
      setArchived(!archived);
      setMsg(!archived
        ? 'Repository archived. It is now read-only — pushes, web commits, uploads and new pull requests/issues are blocked until you unarchive it.'
        : 'Repository unarchived. Writing is allowed again.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function del() {
    if (confirmName !== repo) { setMsg(`Type the repository name (${repo}) to confirm deletion.`); return; }
    try {
      await api(`/api/v1/repos/${owner}/${repo}`, { method: 'DELETE', body: { name: repo } });
      navigate('#/repositories');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <div className="max-w-2xl space-y-4">
      <Card className="border-[#f85149] p-5">
        <h2 className="mb-3 text-base font-semibold text-[#f85149]">Danger zone</h2>
        <form onSubmit={rename} className="flex flex-wrap gap-2">
          <Input placeholder="New repository name" value={newName} onChange={(e) => setNewName(e.target.value)} required className="max-w-64" />
          <Button type="submit">Rename</Button>
        </form>
        <form onSubmit={transfer} className="mt-3 flex flex-wrap gap-2">
          <Input placeholder="Transfer to user or org" value={transferTo} onChange={(e) => setTransferTo(e.target.value)} required className="max-w-64" />
          <Button type="submit">Transfer</Button>
        </form>
        <div className="mt-3">
          <p className="mb-2 text-sm font-semibold">{archived ? 'Unarchive this repository' : 'Archive this repository'}</p>
          <p className="mb-2 text-xs text-[#7d8590]">{archived ? 'This repository is archived and read-only. Unarchiving restores pushes, web commits, uploads and new pull requests/issues.' : 'Archiving makes the repository read-only. You can still view and clone it, but no one can push or make changes until it is unarchived.'}</p>
          <Button onClick={archiveToggle}>{archived ? 'Unarchive repository' : 'Archive repository'}</Button>
        </div>
        <div className="mt-4 border-t border-[#30363d] pt-4">
          <p className="text-sm font-semibold">Delete this repository</p>
          <p className="text-xs text-[#7d8590]">Once deleted, there is no going back. Type the repository name to confirm.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Input placeholder={repo} value={confirmName} onChange={(e) => setConfirmName(e.target.value)} className="max-w-64" />
            <Button variant="danger" onClick={del}>Delete repository</Button>
          </div>
        </div>
        {msg && <p className="mt-3 text-sm text-[#7d8590]">{msg}</p>}
      </Card>
    </div>
  );
}
