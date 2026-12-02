import { useState } from 'react';
import { api, getStoredUser, listOf, setSession, unwrap, type PatToken, type SshKey, type User } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, ErrorBox, Input, Loading, PageTitle, Textarea, timeAgo } from '../components/ui';

type Section = 'profile' | 'emails' | 'password' | 'twofa' | 'ssh' | 'gpg' | 'tokens' | 'apps' | 'sessions';

export default function AccountSettingsPage({ section }: { section?: string }) {
  const active = (section as Section) || 'profile';
  const user = getStoredUser();
  const tabs: { key: Section; label: string }[] = [
    { key: 'profile', label: 'Profile' },
    { key: 'emails', label: 'Emails' },
    { key: 'password', label: 'Password' },
    { key: 'twofa', label: 'Two-factor auth' },
    { key: 'ssh', label: 'SSH keys' },
    { key: 'gpg', label: 'GPG keys' },
    { key: 'tokens', label: 'Personal access tokens' },
    { key: 'apps', label: 'Authorized applications' },
    { key: 'sessions', label: 'Sessions' },
  ];
  return (
    <div>
      <PageTitle title="Settings" subtitle={`Account settings for ${user?.username ?? ''}`} />
      <p className="mb-3 text-sm text-[#7d8590]">Butuh bantuan? Baca <a href="#/guide" className="text-[#58a6ff] hover:underline">Panduan SB Git</a> — cara memakai semua fitur, langkah demi langkah.</p>
      <div className="mb-4 flex gap-1 overflow-x-auto border-b border-[#30363d]">
        {tabs.map((t) => (
          <a key={t.key} href={`#/settings/${t.key === 'profile' ? '' : t.key}`} className={`whitespace-nowrap px-3 py-2 text-sm ${active === t.key ? 'border-b-2 border-[#f778ba] font-semibold text-[#e6edf3]' : 'text-[#7d8590] hover:text-[#e6edf3]'}`}>
            {t.label}
          </a>
        ))}
      </div>
      {active === 'profile' && <ProfileSection />}
      {active === 'emails' && <EmailsSection />}
      {active === 'password' && <PasswordSection />}
      {active === 'twofa' && <TwoFaSection />}
      {active === 'ssh' && <SshSection />}
      {active === 'gpg' && <GpgSection />}
      {active === 'tokens' && <TokensSection />}
      {active === 'apps' && <AppsSection />}
      {active === 'sessions' && <SessionsSection />}
    </div>
  );
}

function ProfileSection() {
  const me = useApi(() => api<Record<string, unknown>>('/api/v1/auth/me'));
  // GET /auth/me mengembalikan {user: {...}} — unwrap.
  const meUser = unwrap<User>(me.data, 'user');
  const [bio, setBio] = useState('');
  const [location, setLocation] = useState('');
  const [website, setWebsite] = useState('');
  const [company, setCompany] = useState('');
  const [name, setName] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState('');
  if (meUser && !loaded) {
    setBio(meUser.bio ?? ''); setLocation(meUser.location ?? ''); setWebsite(meUser.website ?? '');
    setCompany(meUser.company ?? ''); setName(meUser.name ?? ''); setLoaded(true);
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<Record<string, unknown>>('/api/v1/auth/me', { method: 'PATCH', body: { bio, location, website, company, name } });
      const token = localStorage.getItem('sbgit_token') ?? '';
      const saved = unwrap<User>(r, 'user');
      if (saved) setSession(token, saved);
      setMsg('Profile updated.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  if (me.loading) return <Loading />;
  if (me.error) return <ErrorBox err={me.error} onRetry={me.reload} />;
  return (
    <Card className="max-w-2xl p-5">
      <form onSubmit={save} className="space-y-4">
        <label className="block text-sm"><span className="mb-1 block">Name</span><Input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="block text-sm"><span className="mb-1 block">Bio</span><Textarea value={bio} onChange={(e) => setBio(e.target.value)} rows={3} /></label>
        <label className="block text-sm"><span className="mb-1 block">Company</span><Input value={company} onChange={(e) => setCompany(e.target.value)} /></label>
        <label className="block text-sm"><span className="mb-1 block">Location</span><Input value={location} onChange={(e) => setLocation(e.target.value)} /></label>
        <label className="block text-sm"><span className="mb-1 block">Website</span><Input value={website} onChange={(e) => setWebsite(e.target.value)} /></label>
        {msg && <p className="text-sm text-[#7d8590]">{msg}</p>}
        <Button type="submit" variant="success">Update profile</Button>
      </form>
    </Card>
  );
}

function EmailsSection() {
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/settings/emails'));
  const emails = listOf<{ email: string; verified?: boolean; primary?: boolean }>(res.data);
  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/v1/settings/emails', { body: { email } });
      setEmail('');
      setMsg('Verification link sent to your local outbox (no real SMTP is configured on this server).');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Emails</h2>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-1">
        {emails.map((e) => (
          <li key={e.email} className="text-sm">{e.email} {e.verified ? '· Verified' : '· Unverified'} {e.primary ? '· Primary' : ''}</li>
        ))}
        {emails.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No extra emails recorded.</li>}
      </ul>
      <form onSubmit={add} className="mt-4 flex gap-2">
        <Input type="email" placeholder="Add an email address" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <Button type="submit">Add</Button>
      </form>
      {msg && <p className="mt-2 text-sm text-[#7d8590]">{msg}</p>}
    </Card>
  );
}

function PasswordSection() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState('');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/v1/auth/change-password', { method: 'POST', body: { current_password: current, new_password: next } });
      setCurrent(''); setNext('');
      setMsg('Password changed.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <form onSubmit={save} className="space-y-4">
        <label className="block text-sm"><span className="mb-1 block">Current password</span><Input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} required autoComplete="current-password" /></label>
        <label className="block text-sm"><span className="mb-1 block">New password</span><Input type="password" value={next} onChange={(e) => setNext(e.target.value)} required autoComplete="new-password" /></label>
        {msg && <p className="text-sm text-[#7d8590]">{msg}</p>}
        <Button type="submit" variant="success">Change password</Button>
      </form>
    </Card>
  );
}

function TwoFaSection() {
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  const [enroll, setEnroll] = useState<{ otpauth_url?: string; secret?: string; backup_codes?: string[] } | null>(null);
  async function start() {
    try {
      const r = await api<{ otpauth_url?: string; secret?: string; backup_codes?: string[] }>('/api/v1/auth/2fa/enroll', { method: 'POST' });
      setEnroll(r);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function verify(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/v1/auth/2fa/verify', { method: 'POST', body: { code } });
      setMsg('Two-factor authentication enabled.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function disable() {
    try {
      await api('/api/v1/auth/2fa/disable', { method: 'POST' });
      setMsg('Two-factor authentication disabled.');
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Two-factor authentication (TOTP)</h2>
      <p className="mb-3 text-sm text-[#7d8590]">The backend has no 2FA-status endpoint, so this page does not show a status it cannot verify. Enroll below to enable TOTP on this account.</p>
      <Button onClick={start}>Enroll TOTP</Button>
      {enroll && (
        <div className="mt-3 space-y-2 text-sm">
          <p>Scan this in your authenticator app, or enter the secret manually:</p>
          {enroll.otpauth_url && <p className="break-all font-mono text-xs">{enroll.otpauth_url}</p>}
          {enroll.secret && <p className="font-mono text-xs">Secret: {enroll.secret}</p>}
          {enroll.backup_codes && (
            <div>
              <p className="font-semibold">Backup codes — save them somewhere safe:</p>
              <ul className="font-mono text-xs">{enroll.backup_codes.map((c) => <li key={c}>{c}</li>)}</ul>
            </div>
          )}
          <form onSubmit={verify} className="flex gap-2">
            <Input placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} required className="max-w-40" />
            <Button type="submit" variant="success">Verify &amp; enable</Button>
          </form>
        </div>
      )}
      <div className="mt-3"><Button variant="danger" onClick={disable}>Disable 2FA</Button></div>
      {msg && <p className="mt-2 text-sm text-[#7d8590]">{msg}</p>}
    </Card>
  );
}

function SshSection() {
  const [title, setTitle] = useState('');
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/settings/ssh-keys'));
  const keys = listOf<SshKey>(res.data);
  // Info transport SSH (ronde 6, G-1): contoh URL + perintah uji yang
  // benar untuk server ini (port 22 → bentuk scp-like ala GitHub).
  const sshInfo = useApi(() => api<Record<string, unknown>>('/api/v1/ssh/info'), []);
  const sshEnabled = sshInfo.data?.enabled === true;
  const sshPort = typeof sshInfo.data?.port === 'number' ? (sshInfo.data.port as number) : null;
  const sshFingerprint = typeof sshInfo.data?.host_key_fingerprint === 'string' ? (sshInfo.data.host_key_fingerprint as string) : '';
  const sshHost = window.location.hostname;
  const sshExample = sshEnabled && sshPort !== null && sshPort !== 22
    ? `ssh://git@${sshHost}:${sshPort}/username/repo.git`
    : `git@${sshHost}:username/repo.git`;
  const sshTestCommand = sshEnabled && sshPort !== null && sshPort !== 22
    ? `ssh -T git@${sshHost} -p ${sshPort}`
    : `ssh -T git@${sshHost}`;
  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/v1/settings/ssh-keys', { body: { title, key } });
      setTitle(''); setKey('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(id: string | number) {
    try {
      await api(`/api/v1/settings/ssh-keys/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">SSH keys</h2>
      {sshEnabled ? (
        <p className="mb-3 text-sm text-[#7d8590]">These keys are used for git-over-SSH: <code className="text-xs">git clone {sshExample}</code>. Test your connection with <code className="text-xs">{sshTestCommand}</code>.</p>
      ) : (
        <p className="mb-3 text-sm text-[#7d8590]">SSH transport is not available on this SB Git server right now — use HTTPS with a personal access token.</p>
      )}
      {sshEnabled && sshFingerprint && (
        <p className="mb-3 break-all text-sm text-[#7d8590]">Host key fingerprint: <code className="text-xs">{sshFingerprint}</code> — check it matches when SSH asks you to confirm the host.</p>
      )}
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-2">
        {keys.map((k) => (
          <li key={String(k.id)} className="flex items-center justify-between text-sm">
            <span>{k.title} <span className="text-xs text-[#7d8590]">{k.fingerprint ?? ''} · {timeAgo(k.created_at)}</span></span>
            <Button variant="ghost" onClick={() => remove(k.id)}>Delete</Button>
          </li>
        ))}
        {keys.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No SSH keys yet.</li>}
      </ul>
      <form onSubmit={add} className="mt-4 space-y-3">
        <Input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} required />
        <Textarea placeholder="ssh-ed25519 AAAA… or ssh-rsa AAAA…" value={key} onChange={(e) => setKey(e.target.value)} rows={3} required className="font-mono text-xs" />
        {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
        <Button type="submit" variant="success">Add SSH key</Button>
      </form>
    </Card>
  );
}

function GpgSection() {
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/settings/gpg-keys'));
  const keys = listOf<{ id: string | number; fingerprint?: string; key_id?: string; created_at?: string }>(res.data);
  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/v1/settings/gpg-keys', { body: { key } });
      setKey('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(id: string | number) {
    try {
      await api(`/api/v1/settings/gpg-keys/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">GPG keys</h2>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-2">
        {keys.map((k) => (
          <li key={String(k.id)} className="flex items-center justify-between text-sm">
            <span className="font-mono text-xs">{k.fingerprint ?? k.key_id ?? String(k.id)} <span className="text-[#7d8590]">{timeAgo(k.created_at)}</span></span>
            <Button variant="ghost" onClick={() => remove(k.id)}>Delete</Button>
          </li>
        ))}
        {keys.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No GPG keys yet.</li>}
      </ul>
      <form onSubmit={add} className="mt-4 space-y-3">
        <Textarea placeholder="Paste your public GPG key (armored)…" value={key} onChange={(e) => setKey(e.target.value)} rows={5} required className="font-mono text-xs" />
        {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
        <Button type="submit" variant="success">Add GPG key</Button>
      </form>
    </Card>
  );
}

function TokensSection() {
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState('repo');
  const [expiry, setExpiry] = useState('');
  const [newToken, setNewToken] = useState('');
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/auth/tokens'));
  const tokens = listOf<PatToken>(res.data);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ token: string }>('/api/v1/auth/tokens', {
        body: { name, scopes: scopes.split(',').map((s) => s.trim()).filter(Boolean), expires_at: expiry || undefined },
      });
      setNewToken(r.token);
      setName('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function revoke(id: string | number) {
    try {
      await api(`/api/v1/auth/tokens/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <div className="max-w-2xl space-y-4">
      {newToken && (
        <Card className="border-[#3fb950] p-5">
          <p className="text-sm font-semibold text-[#3fb950]">Your new token — shown only once. Copy it now.</p>
          <code className="mt-2 block break-all rounded bg-[#0d1117] p-2 text-xs">{newToken}</code>
          <Button className="mt-2" onClick={() => { void navigator.clipboard.writeText(newToken); }}>Copy token</Button>
        </Card>
      )}
      <Card className="p-5">
        <h2 className="mb-2 text-base font-semibold">Personal access tokens</h2>
        <p className="mb-3 text-sm text-[#7d8590]">Use a token as the password for HTTPS git push (any username), or as a Bearer token for the REST API. Only the hash is stored server-side.</p>
        {res.loading && <Loading />}
        {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
        <ul className="space-y-2">
          {tokens.map((t) => (
            <li key={String(t.id)} className="flex items-center justify-between text-sm">
              <span>{t.name} <span className="text-xs text-[#7d8590]">scopes: {(t.scopes ?? []).join(', ') || '—'} · created {timeAgo(t.created_at)}{t.expires_at ? ` · expires ${t.expires_at}` : ''}{t.last_used_at ? ` · last used ${timeAgo(t.last_used_at)}` : ''}</span></span>
              <Button variant="danger" onClick={() => revoke(t.id)}>Revoke</Button>
            </li>
          ))}
          {tokens.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No tokens yet.</li>}
        </ul>
        <form onSubmit={create} className="mt-4 space-y-3">
          <Input placeholder="Token name (e.g. laptop)" value={name} onChange={(e) => setName(e.target.value)} required />
          <Input placeholder="Scopes (comma-separated: repo, issues, admin:org, delete_repo)" value={scopes} onChange={(e) => setScopes(e.target.value)} />
          <p className="text-xs text-[#7d8590]">Granular scopes: <code>repo</code> (repositories &amp; git push), <code>issues</code>, <code>admin:org</code> (manage organizations), <code>delete_repo</code> (delete repositories). The server rejects unknown scopes.</p>
          <Input placeholder="Expiry date (optional, YYYY-MM-DD)" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
          {msg && <p className="text-sm text-[#f85149]">{msg}</p>}
          <Button type="submit" variant="success">Generate new token</Button>
        </form>
      </Card>
    </div>
  );
}

function AppsSection() {
  const [name, setName] = useState('');
  const [redirect, setRedirect] = useState('');
  const [msg, setMsg] = useState('');
  const [created, setCreated] = useState<{ client_id?: string; client_secret?: string } | null>(null);
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/settings/oauth-apps'));
  const apps = listOf<{ id: string | number; name: string; client_id?: string; created_at?: string }>(res.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ client_id?: string; client_secret?: string }>('/api/v1/settings/oauth-apps', { body: { name, redirect_uri: redirect } });
      setCreated(r);
      setName(''); setRedirect('');
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function revoke(id: string | number) {
    try {
      await api(`/api/v1/settings/oauth-apps/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div className="max-w-2xl space-y-4">
      {created && (
        <Card className="border-[#3fb950] p-5">
          <p className="text-sm font-semibold text-[#3fb950]">OAuth app created — the client secret is shown only once.</p>
          <p className="mt-2 text-xs">Client ID: <code className="break-all">{created.client_id ?? ''}</code></p>
          <p className="mt-1 text-xs">Client secret: <code className="break-all">{created.client_secret ?? ''}</code></p>
        </Card>
      )}
      <Card className="p-5">
        <h2 className="mb-2 text-base font-semibold">OAuth applications</h2>
        {res.loading && <Loading />}
        {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
        <ul className="space-y-2">
          {apps.map((a) => (
            <li key={String(a.id)} className="flex items-center justify-between text-sm">
              <span>{a.name} <span className="text-xs text-[#7d8590]">{a.client_id ?? ''}</span></span>
              <Button variant="ghost" onClick={() => revoke(a.id)}>Delete</Button>
            </li>
          ))}
          {apps.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No OAuth apps yet.</li>}
        </ul>
        <form onSubmit={create} className="mt-4 space-y-3">
          <Input placeholder="Application name" value={name} onChange={(e) => setName(e.target.value)} required />
          <Input placeholder="Authorization callback URL" value={redirect} onChange={(e) => setRedirect(e.target.value)} />
          <Button type="submit" variant="success">Register new OAuth application</Button>
        </form>
      </Card>
      <Card className="p-5">
        <h2 className="mb-2 text-base font-semibold">Authorized applications</h2>
        <p className="text-sm text-[#7d8590]">
          The backend has no list-authorized-applications endpoint yet, so this page does not invent one.
          Authorizations granted through the OAuth authorize flow are recorded server-side; a list/revoke UI will appear here once the endpoint exists.
        </p>
        {msg && <p className="mt-2 text-sm text-[#f85149]">{msg}</p>}
      </Card>
    </div>
  );
}

function SessionsSection() {
  const [msg, setMsg] = useState('');
  const res = useApi(() => api<Record<string, unknown>>('/api/v1/auth/sessions'));
  const sessions = listOf<{ id: string | number; ip?: string; user_agent?: string; current?: boolean; created_at?: string; last_seen?: string }>(res.data);
  async function revoke(id: string | number) {
    try {
      await api(`/api/v1/auth/sessions/${id}`, { method: 'DELETE' });
      res.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <Card className="max-w-2xl p-5">
      <h2 className="mb-2 text-base font-semibold">Sessions</h2>
      {res.loading && <Loading />}
      {res.error && <ErrorBox err={res.error} onRetry={res.reload} />}
      <ul className="space-y-2">
        {sessions.map((s) => (
          <li key={String(s.id)} className="flex items-center justify-between text-sm">
            <span>{s.user_agent ?? 'Unknown client'} <span className="text-xs text-[#7d8590]">{s.ip ?? ''} · {timeAgo(s.last_seen ?? s.created_at)}{s.current ? ' · This session' : ''}</span></span>
            {!s.current && <Button variant="ghost" onClick={() => revoke(s.id)}>Revoke</Button>}
          </li>
        ))}
        {sessions.length === 0 && !res.loading && !res.error && <li className="text-sm text-[#7d8590]">No sessions reported.</li>}
      </ul>
      {msg && <p className="mt-2 text-sm text-[#f85149]">{msg}</p>}
    </Card>
  );
}
