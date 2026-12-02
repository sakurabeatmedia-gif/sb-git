import { useState } from 'react';
import { api, listOf } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, ErrorBox, Input, Loading, Markdown, PageTitle, Select, Textarea } from '../components/ui';

interface VulnReport {
  id?: string | number;
  number?: number;
  title?: string;
  body?: string;
  severity?: string;
  state?: string;
  reporter?: string;
  created_at?: string;
}

interface CodeAlert {
  id?: string;
  number?: number;
  rule_id?: string;
  rule_name?: string;
  severity?: string;
  state?: string;
  file_path?: string;
  line_start?: number;
  snippet?: string;
  message?: string;
  dismissed_reason?: string | null;
  dismissed_by_name?: string | null;
  created_at?: string;
}

interface DepAlert {
  id?: string;
  number?: number;
  ecosystem?: string;
  package_name?: string;
  installed_version?: string;
  advisory_id?: string;
  severity?: string;
  summary?: string;
  fixed_version?: string;
  state?: string;
  fix_pr_number?: number | null;
  manifest_path?: string;
  dismissed_reason?: string | null;
  dismissed_by_name?: string | null;
  created_at?: string;
}

const SEV_BADGE: Record<string, string> = {
  critical: 'bg-[#f85149] text-white',
  high: 'bg-[#d29922] text-black',
  medium: 'bg-[#1f6feb] text-white',
  low: 'bg-[#7d8590] text-white',
};

function sevBadge(sev?: string) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-semibold ${SEV_BADGE[sev ?? ''] ?? 'bg-[#7d8590] text-white'}`}>{sev ?? ''}</span>;
}

export function SecurityPage({ owner, repo }: { owner: string; repo: string }) {
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState('medium');
  const [report, setReport] = useState('');
  const [msg, setMsg] = useState('');
  const [csState, setCsState] = useState('open');
  const [csSeverity, setCsSeverity] = useState('');
  const [depState, setDepState] = useState('open');
  const [depSeverity, setDepSeverity] = useState('');
  const [scanMsg, setScanMsg] = useState('');
  const policy = useApi(() => api<{ policy?: string }>(`/api/v1/repos/${owner}/${repo}/security/policy`));
  const graph = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/dependencies`));
  const vulns = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/vulnerabilities`));
  const overview = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/overview`));
  const reports = listOf<VulnReport>(vulns.data);
  const csBase = `/api/v1/repos/${owner}/${repo}/security/code-scanning/alerts`;
  const csAlerts = useApi(
    () => api<{ alerts?: unknown[]; counts?: Record<string, number> }>(`${csBase}?state=${csState}${csSeverity ? `&severity=${csSeverity}` : ''}`),
    [csState, csSeverity],
  );
  const depBase = `/api/v1/repos/${owner}/${repo}/security/dependabot/alerts`;
  const depAlerts = useApi(
    () => api<{ alerts?: unknown[]; counts?: Record<string, number> }>(`${depBase}?state=${depState}${depSeverity ? `&severity=${depSeverity}` : ''}`),
    [depState, depSeverity],
  );
  const depDb = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/dependabot/database`));
  const csRules = useApi(() => api<{ rules_count?: number; rules?: unknown[] }>(`${csBase}/rules`));
  const csList = listOf<CodeAlert>(csAlerts.data);
  const depList = listOf<DepAlert>(depAlerts.data);

  async function submitReport(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api(`/api/v1/repos/${owner}/${repo}/security/vulnerabilities`, { body: { title, body: report, severity } });
      setTitle(''); setReport('');
      setMsg('Report submitted privately — visible only to maintainers.');
      vulns.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function sbom() {
    try {
      const data = await api<unknown>(`/api/v1/repos/${owner}/${repo}/security/sbom`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${repo}-sbom.json`; a.click();
      URL.revokeObjectURL(url);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function runCodeScan() {
    setScanMsg('Scanning…');
    try {
      const r = await api<{ scan?: { filesScanned?: number; findings?: number; newAlerts?: number; fixedAlerts?: number } }>(
        `/api/v1/repos/${owner}/${repo}/security/code-scanning/scan`, { body: {} },
      );
      const s = r.scan ?? {};
      setScanMsg(`Code scan done: ${s.filesScanned ?? 0} files, ${s.findings ?? 0} findings, ${s.newAlerts ?? 0} new alerts, ${s.fixedAlerts ?? 0} fixed.`);
      csAlerts.reload(); overview.reload();
    } catch (err) { setScanMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function runDepScan() {
    setScanMsg('Scanning dependencies…');
    try {
      const r = await api<{ scan?: { dependencies?: number; matches?: number; newAlerts?: number; fixedAlerts?: number } }>(
        `/api/v1/repos/${owner}/${repo}/security/dependabot/scan`, { body: {} },
      );
      const s = r.scan ?? {};
      setScanMsg(`Dependabot scan done: ${s.dependencies ?? 0} dependencies, ${s.matches ?? 0} matches, ${s.newAlerts ?? 0} new alerts, ${s.fixedAlerts ?? 0} fixed.`);
      depAlerts.reload(); overview.reload();
    } catch (err) { setScanMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function dismissCode(a: CodeAlert, reopen: boolean) {
    try {
      await api(`${csBase}/${a.number}`, { method: 'PATCH', body: reopen ? { state: 'open' } : { state: 'dismissed', dismissed_reason: 'false-positive' } });
      setScanMsg(reopen ? `Alert #${a.number} reopened.` : `Alert #${a.number} dismissed (false positive).`);
      csAlerts.reload();
    } catch (err) { setScanMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function dismissDep(a: DepAlert, reopen: boolean) {
    try {
      await api(`${depBase}/${a.number}`, { method: 'PATCH', body: reopen ? { state: 'open' } : { state: 'dismissed', dismissed_reason: 'false-positive' } });
      setScanMsg(reopen ? `Alert #${a.number} reopened.` : `Alert #${a.number} dismissed (false positive).`);
      depAlerts.reload();
    } catch (err) { setScanMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function fixDep(a: DepAlert) {
    setScanMsg(`Creating fix PR for ${a.package_name}…`);
    try {
      const r = await api<{ fix?: { prNumber?: number; alreadyExisted?: boolean } }>(`${depBase}/${a.number}/fix`, { method: 'POST', body: {} });
      setScanMsg(r.fix?.alreadyExisted
        ? `A fix PR already exists for this alert: #${r.fix?.prNumber}.`
        : `Fix PR #${r.fix?.prNumber} created: bump ${a.package_name} to ${a.fixed_version}.`);
      depAlerts.reload();
    } catch (err) { setScanMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Security" subtitle={`${owner}/${repo} — local pattern scanning + curated advisory database, not GitHub's partner catalogue`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      {scanMsg && <p className="mb-3 text-sm text-[#7d8590]">{scanMsg}</p>}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Security policy (SECURITY.md)</h2>
          {policy.loading && <Loading />}
          {policy.data?.policy ? <Markdown source={policy.data.policy} /> : !policy.loading && <p className="text-sm text-[#7d8590]">No SECURITY.md in this repository yet.</p>}
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Private vulnerability reporting</h2>
          <p className="text-sm text-[#7d8590]">Reports are private issues visible only to maintainers — never shown publicly.</p>
          <form onSubmit={submitReport} className="mt-3 space-y-2">
            <Input placeholder="Short title" value={title} onChange={(e) => setTitle(e.target.value)} required />
            <Select value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity">
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option>
            </Select>
            <Textarea value={report} onChange={(e) => setReport(e.target.value)} rows={5} placeholder="Describe the vulnerability…" required />
            <Button type="submit" variant="success">Submit private report</Button>
          </form>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Code scanning</h2>
          <p className="text-sm text-[#7d8590]">
            Pattern-based static scanner (SAST-lite)
            {typeof csRules.data?.rules_count === 'number' ? ` — ${csRules.data.rules_count} built-in rules` : ''}: dangerous-code patterns + custom patterns from{' '}
            <code>.sbgit/code-scanning.json</code>. Scanned automatically on push to the default branch.
            This is <strong>not CodeQL</strong> — no data-flow/taint analysis, so findings need human review.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button onClick={runCodeScan}>Scan now</Button>
            <Select value={csState} onChange={(e) => setCsState(e.target.value)} aria-label="Alert state">
              <option value="open">Open</option><option value="dismissed">Dismissed</option><option value="fixed">Fixed</option><option value="">All</option>
            </Select>
            <Select value={csSeverity} onChange={(e) => setCsSeverity(e.target.value)} aria-label="Severity filter">
              <option value="">All severities</option><option value="critical">Critical</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
            </Select>
            {csAlerts.data?.counts && (
              <span className="text-xs text-[#7d8590]">
                open {csAlerts.data.counts.open ?? 0} · dismissed {csAlerts.data.counts.dismissed ?? 0} · fixed {csAlerts.data.counts.fixed ?? 0}
              </span>
            )}
          </div>
          {csAlerts.loading && <Loading />}
          {csAlerts.error && <ErrorBox err={csAlerts.error} onRetry={csAlerts.reload} />}
          <ul className="mt-3 space-y-3">
            {csList.map((a) => (
              <li key={String(a.id ?? a.number)} className="rounded border border-[#30363d] p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {sevBadge(a.severity)}
                  <span className="font-semibold">#{a.number} {a.rule_name ?? a.rule_id}</span>
                  <span className="text-xs text-[#7d8590]">{a.state}{a.dismissed_reason ? ` · ${a.dismissed_reason}` : ''}{a.dismissed_by_name ? ` by ${a.dismissed_by_name}` : ''}</span>
                </div>
                <p className="mt-1 font-mono text-xs">{a.file_path}:{a.line_start}</p>
                {a.snippet && <pre className="mt-1 overflow-auto whitespace-pre-wrap rounded bg-[#0d1117] p-1.5 font-mono text-xs">{a.snippet}</pre>}
                {a.message && <p className="mt-1 text-xs text-[#7d8590]">{a.message}</p>}
                {a.state === 'open' && (
                  <Button className="mt-2" onClick={() => dismissCode(a, false)}>Dismiss</Button>
                )}
                {a.state === 'dismissed' && (
                  <Button className="mt-2" onClick={() => dismissCode(a, true)}>Reopen</Button>
                )}
              </li>
            ))}
            {csList.length === 0 && !csAlerts.loading && !csAlerts.error && (
              <li className="text-sm text-[#7d8590]">No code scanning alerts{csState ? ` (${csState})` : ''} on the default branch.</li>
            )}
          </ul>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Dependabot alerts</h2>
          <p className="text-sm text-[#7d8590]">
            Dependencies are matched against a built-in curated advisory database
            ({typeof depDb.data?.entries === 'number' ? `${depDb.data.entries} entries` : '…'}
            {typeof depDb.data?.updated === 'string' ? `, updated ${depDb.data.updated}` : ''}) —{' '}
            <strong>not the GitHub Advisory Database</strong>. A clean scan means no match in this curated list,
            not that the dependencies are vulnerability-free. Matched against versions declared in manifests; lockfiles are not resolved.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button onClick={runDepScan}>Scan now</Button>
            <Select value={depState} onChange={(e) => setDepState(e.target.value)} aria-label="Alert state">
              <option value="open">Open</option><option value="dismissed">Dismissed</option><option value="fixed">Fixed</option><option value="">All</option>
            </Select>
            <Select value={depSeverity} onChange={(e) => setDepSeverity(e.target.value)} aria-label="Severity filter">
              <option value="">All severities</option><option value="critical">Critical</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
            </Select>
            {depAlerts.data?.counts && (
              <span className="text-xs text-[#7d8590]">
                open {depAlerts.data.counts.open ?? 0} · dismissed {depAlerts.data.counts.dismissed ?? 0} · fixed {depAlerts.data.counts.fixed ?? 0}
              </span>
            )}
          </div>
          {depAlerts.loading && <Loading />}
          {depAlerts.error && <ErrorBox err={depAlerts.error} onRetry={depAlerts.reload} />}
          <ul className="mt-3 space-y-3">
            {depList.map((a) => (
              <li key={String(a.id ?? a.number)} className="rounded border border-[#30363d] p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {sevBadge(a.severity)}
                  <span className="font-semibold">#{a.number} {a.package_name}</span>
                  <span className="text-xs text-[#7d8590]">{a.ecosystem} · {a.installed_version} → {a.fixed_version} · {a.state}</span>
                </div>
                <p className="mt-1 text-xs"><strong>{a.advisory_id}</strong> — {a.summary}</p>
                <p className="mt-0.5 text-xs text-[#7d8590]">Manifest: {a.manifest_path}{a.fix_pr_number ? ` · fix PR #${a.fix_pr_number}` : ''}{a.dismissed_reason ? ` · dismissed: ${a.dismissed_reason}` : ''}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {a.state === 'open' && (
                    <>
                      <Button variant="success" onClick={() => fixDep(a)}>Create fix PR</Button>
                      <Button onClick={() => dismissDep(a, false)}>Dismiss</Button>
                    </>
                  )}
                  {a.state === 'dismissed' && (
                    <Button onClick={() => dismissDep(a, true)}>Reopen</Button>
                  )}
                </div>
              </li>
            ))}
            {depList.length === 0 && !depAlerts.loading && !depAlerts.error && (
              <li className="text-sm text-[#7d8590]">No Dependabot alerts{depState ? ` (${depState})` : ''} on the default branch.</li>
            )}
          </ul>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Dependency graph</h2>
          {graph.loading && <Loading />}
          {graph.error && <ErrorBox err={graph.error} onRetry={graph.reload} />}
          {graph.data && (
            <>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(graph.data, null, 2)}</pre>
              <p className="mt-2 text-xs text-[#7d8590]">Parsed from manifests (package.json, requirements.txt, go.mod, Cargo.toml, composer.json, Gemfile) in the default branch.</p>
            </>
          )}
          <Button className="mt-3" onClick={sbom}>Download SBOM (SPDX JSON)</Button>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Vulnerability reports</h2>
          {vulns.loading && <Loading />}
          {vulns.error && <ErrorBox err={vulns.error} onRetry={vulns.reload} />}
          <ul className="space-y-2">
            {reports.map((v) => (
              <li key={String(v.id ?? v.number)} className="text-sm">
                <span className="font-semibold">{v.title ?? `#${v.number ?? ''}`}</span>{' '}
                <span className="text-xs text-[#7d8590]">{v.severity ?? ''} · {v.state ?? ''} · reported by {v.reporter ?? ''}</span>
                {v.body && <p className="mt-0.5 text-xs text-[#7d8590]">{v.body}</p>}
              </li>
            ))}
            {reports.length === 0 && !vulns.loading && !vulns.error && <li className="text-sm text-[#7d8590]">No vulnerability reports.</li>}
          </ul>
          <h2 className="mb-2 mt-4 text-sm font-semibold">Secret scanning — status</h2>
          <p className="text-sm text-[#7d8590]">
            Pushes are scanned with local patterns (AWS keys, private keys, generic high-entropy tokens). A matching push is blocked with a clear message.
            This is local-pattern scanning — it is not GitHub's partner secret catalogue and cannot notify third-party providers.
            The same patterns also appear as code-scanning alerts when found in the tree.
          </p>
          {overview.data && (
            <>
              <h2 className="mb-2 mt-4 text-sm font-semibold">Overview (raw)</h2>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(overview.data, null, 2)}</pre>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
