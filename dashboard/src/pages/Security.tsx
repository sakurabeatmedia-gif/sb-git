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

export function SecurityPage({ owner, repo }: { owner: string; repo: string }) {
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState('medium');
  const [report, setReport] = useState('');
  const [msg, setMsg] = useState('');
  const policy = useApi(() => api<{ policy?: string }>(`/api/v1/repos/${owner}/${repo}/security/policy`));
  const graph = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/dependencies`));
  const vulns = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/vulnerabilities`));
  const overview = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/security/overview`));
  const reports = listOf<VulnReport>(vulns.data);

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

  return (
    <div>
      <PageTitle title="Security" subtitle={`${owner}/${repo} — honest local scanning, not a partner vulnerability catalogue`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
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
          <h2 className="mb-2 text-sm font-semibold">Dependency graph</h2>
          {graph.loading && <Loading />}
          {graph.error && <ErrorBox err={graph.error} onRetry={graph.reload} />}
          {graph.data && (
            <>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(graph.data, null, 2)}</pre>
              <p className="mt-2 text-xs text-[#7d8590]">Parsed from manifests (package.json, requirements.txt, go.mod, Cargo.toml) in the default branch.</p>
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
          </p>
          <h2 className="mb-2 mt-4 text-sm font-semibold">Code scanning</h2>
          <p className="text-sm text-[#7d8590]">
            No code-scanning engine is bundled with SB Git. A scanner can be plugged in later as a hook; this page states that honestly instead of claiming coverage.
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
