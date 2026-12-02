import { useEffect, useState } from 'react';
import { api, apiBlob, apiText, getStoredUser, goLogin, listOf, unwrap, type Workflow, type WorkflowRun } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select, SignInPrompt, timeAgo } from '../components/ui';

export function ActionsPage({ owner, repo }: { owner: string; repo: string }) {
  const me = getStoredUser();
  const [selected, setSelected] = useState('');
  const [dispatchRef, setDispatchRef] = useState('main');
  const [dispatchInputs, setDispatchInputs] = useState('');
  const [msg, setMsg] = useState('');
  const workflows = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/workflows`));
  const runs = useApi(
    () => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/runs${selected ? `?workflow=${encodeURIComponent(selected)}` : ''}`),
    [selected],
  );
  const wlist = listOf<Workflow>(workflows.data);
  const rlist = listOf<WorkflowRun>(runs.data);

  async function dispatch() {
    if (!selected) return;
    if (!me) { goLogin(); return; }
    try {
      let inputs: Record<string, string> = {};
      if (dispatchInputs.trim()) inputs = JSON.parse(dispatchInputs);
      await api(`/api/v1/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(selected)}/dispatch`, {
        body: { ref: dispatchRef, inputs },
      });
      setMsg('Workflow dispatched.');
      runs.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Actions" subtitle={`${owner}/${repo} — workflows from .github/workflows/*.yml, run by the local runner`} />
      <p className="mb-4 text-sm text-[#7d8590]">Workflows in <code>.github/workflows/*.yml</code> run automatically on <code>push</code> and <code>pull_request</code> (opened / synchronize / reopened), honouring each workflow&apos;s <code>on:</code> branches/paths/types filters — plus manual dispatch. The local runner executes <code>run:</code> steps in bash. Built-in <code>uses:</code> actions: <code>actions/checkout</code>, <code>actions/setup-node</code> (system node), <code>actions/setup-python</code> (system python3), <code>actions/cache</code>, <code>actions/upload-artifact</code> and <code>actions/download-artifact</code> (same-run artifacts only); any other <code>uses:</code> fails the step with a clear message. There is no cloud runner fleet.</p>
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="grid gap-6 lg:grid-cols-3">
        <div>
          <h2 className="mb-2 text-base font-semibold">Workflows</h2>
          {workflows.loading && <Loading />}
          {workflows.error && <ErrorBox err={workflows.error} onRetry={workflows.reload} />}
          {!workflows.loading && !workflows.error && wlist.length === 0 && (
            <Empty title="No workflows" hint="Add a YAML file under .github/workflows/ in this repository." />
          )}
          <ul className="space-y-2">
            {wlist.map((w) => (
              <li key={w.name}>
                <button
                  type="button"
                  onClick={() => setSelected(w.name)}
                  className={`w-full rounded-md border px-3 py-2 text-left text-sm ${selected === w.name ? 'border-[#58a6ff] bg-[#161b22]' : 'border-[#30363d] bg-[#161b22] hover:bg-[#21262d]'}`}
                >
                  {w.name}
                  {w.path && <span className="block text-xs text-[#7d8590]">{w.path}</span>}
                </button>
              </li>
            ))}
          </ul>
          {selected && (
            <Card className="mt-4 p-4">
              <h3 className="text-sm font-semibold">Run workflow: {selected}</h3>
              {me ? (
                <>
                  <label className="mt-2 block text-sm"><span className="mb-1 block">Branch / ref</span><Input value={dispatchRef} onChange={(e) => setDispatchRef(e.target.value)} /></label>
                  <label className="mt-2 block text-sm"><span className="mb-1 block">Inputs (JSON object, optional)</span><Input value={dispatchInputs} onChange={(e) => setDispatchInputs(e.target.value)} placeholder='{"name":"value"}' /></label>
                  <Button className="mt-3" onClick={dispatch}>Run workflow</Button>
                </>
              ) : (
                <div className="mt-2"><SignInPrompt action="run this workflow" /></div>
              )}
            </Card>
          )}
        </div>
        <div className="lg:col-span-2">
          <h2 className="mb-2 text-base font-semibold">Runs</h2>
          {runs.loading && <Loading />}
          {runs.error && <ErrorBox err={runs.error} onRetry={runs.reload} />}
          {!runs.loading && !runs.error && rlist.length === 0 && <Empty title="No runs yet" hint="Dispatch a workflow or push to a branch it watches." />}
          <ul className="space-y-2">
            {rlist.map((r) => (
              <Card key={String(r.id)} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${r.id}`} className="text-sm font-semibold">{r.workflow_name ?? r.workflow ?? `Run ${r.id}`}</a>
                  <span className="rounded-full bg-[#30363d] px-2 py-0.5 text-xs">{r.status}{r.conclusion ? ` · ${r.conclusion}` : ''}</span>
                  <span className="ml-auto text-xs text-[#7d8590]">{timeAgo(r.created_at)}</span>
                </div>
                <p className="mt-0.5 text-xs text-[#7d8590]">{r.event ?? ''} · {r.ref ?? r.branch ?? ''}</p>
              </Card>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

export function RunDetailPage({ owner, repo, id }: { owner: string; repo: string; id: string }) {
  const me = getStoredUser();
  const [msg, setMsg] = useState('');
  const [logs, setLogs] = useState('');
  const [artifacts, setArtifacts] = useState<Array<{ name: string; files: Array<{ path: string; size: number }>; size: number; created_at?: string | null }>>([]);
  const run = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}`));
  // GET /actions/runs/:id mengembalikan {run: {...}} — unwrap.
  const r = unwrap<WorkflowRun>(run.data, 'run');
  const active = r && (r.status === 'in_progress' || r.status === 'queued' || r.status === 'running' || r.status === 'pending');

  // Simple polling while the run is active.
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => run.reload(), 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    if (!r) return;
    apiText(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}/logs`).then(setLogs).catch(() => {
      if (r.logs) setLogs(String(r.logs));
    });
    api<{ artifacts: Array<{ name: string; files: Array<{ path: string; size: number }>; size: number; created_at?: string | null }> }>(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}/artifacts`)
      .then((d) => setArtifacts(d.artifacts ?? []))
      .catch(() => setArtifacts([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r?.status, id]);

  async function downloadArtifact(name: string) {
    try {
      const blob = await apiBlob(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}/artifacts/${encodeURIComponent(name)}/download`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${name}.tar.gz`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  async function rerun(all: boolean) {
    if (!me) { goLogin(); return; }
    try {
      await api(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}/rerun`, { method: 'POST', body: { all } });
      setMsg('Re-run requested.');
      run.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function cancel() {
    if (!me) { goLogin(); return; }
    try {
      await api(`/api/v1/repos/${owner}/${repo}/actions/runs/${id}/cancel`, { method: 'POST' });
      setMsg('Cancel requested.');
      run.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  if (run.loading) return <Loading />;
  if (run.error) return <ErrorBox err={run.error} onRetry={run.reload} />;
  if (!r) return <Empty title="Run not found" />;

  return (
    <div>
      <PageTitle
        title={r.workflow_name ?? r.workflow ?? `Run ${id}`}
        subtitle={`${owner}/${repo} · ${r.status}${r.conclusion ? ` · ${r.conclusion}` : ''} · ${timeAgo(r.created_at)}`}
        actions={me ? <>
          <Button onClick={() => rerun(false)}>Re-run failed jobs</Button>
          <Button onClick={() => rerun(true)}>Re-run all jobs</Button>
          {active && <Button variant="danger" onClick={cancel}>Cancel run</Button>}
        </> : undefined}
      />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="space-y-3">
        {(r.jobs ?? []).map((j) => (
          <Card key={String(j.id ?? j.name)} className="p-4">
            <p className="text-sm font-semibold">{j.name} <span className="ml-2 rounded-full bg-[#30363d] px-2 py-0.5 text-xs">{j.status}{j.conclusion ? ` · ${j.conclusion}` : ''}</span></p>
            {(j.steps ?? []).map((s, i) => (
              <div key={i} className="mt-2 border-t border-[#21262d] pt-2">
                <p className="text-sm">{s.name} <span className="text-xs text-[#7d8590]">{s.status}{s.conclusion ? ` · ${s.conclusion}` : ''}</span></p>
                {s.logs && <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-[#0d1117] p-2 text-xs">{s.logs}</pre>}
              </div>
            ))}
          </Card>
        ))}
        {(r.jobs ?? []).length === 0 && <Empty title="No jobs reported for this run yet" />}
      </div>
      <Card className="mt-4 p-4">
        <h3 className="mb-2 text-sm font-semibold">Artifacts</h3>
        {artifacts.length === 0 && <p className="text-sm text-[#7d8590]">No artifacts uploaded by this run.</p>}
        <ul className="space-y-1">
          {artifacts.map((a) => (
            <li key={a.name} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>{a.name} <span className="text-xs text-[#7d8590]">{a.files.length} file(s){a.size ? ` · ${a.size < 1024 ? `${a.size} B` : `${(a.size / 1024).toFixed(1)} KiB`}` : ''}</span></span>
              <Button variant="ghost" onClick={() => downloadArtifact(a.name)}>Download (.tar.gz)</Button>
            </li>
          ))}
        </ul>
      </Card>
      <Card className="mt-4 p-4">
        <h3 className="mb-2 text-sm font-semibold">Logs</h3>
        {logs ? <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-xs leading-relaxed">{logs}</pre> : <p className="text-sm text-[#7d8590]">No logs available yet.</p>}
      </Card>
    </div>
  );
}

export function SecretsVariablesPage({ owner, repo }: { owner: string; repo: string }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [kind, setKind] = useState<'secret' | 'variable'>('secret');
  const [msg, setMsg] = useState('');
  const secrets = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/secrets`));
  const variables = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/actions/variables`));

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const path = kind === 'secret' ? 'secrets' : 'variables';
      await api(`/api/v1/repos/${owner}/${repo}/actions/${path}`, { body: { name, value } });
      setName(''); setValue('');
      setMsg(`${kind === 'secret' ? 'Secret' : 'Variable'} saved. Values are never returned by the API.`);
      secrets.reload(); variables.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function remove(path: string, name: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/actions/${path}/${encodeURIComponent(name)}`, { method: 'DELETE' });
      secrets.reload(); variables.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <PageTitle title="Actions secrets & variables" subtitle={`${owner}/${repo} — values are encrypted at rest and masked in logs; they are never shown again after saving.`} />
      {msg && <p className="mb-3 text-sm text-[#7d8590]">{msg}</p>}
      <div className="grid gap-6 md:grid-cols-2">
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Secrets</h2>
          {secrets.loading && <Loading />}
          {secrets.error && <ErrorBox err={secrets.error} onRetry={secrets.reload} />}
          <ul className="space-y-1">
            {listOf<{ id: string | number; name: string }>(secrets.data).map((s) => (
              <li key={String(s.id)} className="flex items-center justify-between text-sm">
                <span>{s.name} <span className="text-xs text-[#7d8590]">••••••••</span></span>
                <Button variant="ghost" onClick={() => remove('secrets', s.name)}>Delete</Button>
              </li>
            ))}
          </ul>
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Variables</h2>
          {variables.loading && <Loading />}
          {variables.error && <ErrorBox err={variables.error} onRetry={variables.reload} />}
          <ul className="space-y-1">
            {listOf<{ id: string | number; name: string; value?: string }>(variables.data).map((v) => (
              <li key={String(v.id)} className="flex items-center justify-between text-sm">
                <span>{v.name}{v.value !== undefined ? ` = ${v.value}` : ''}</span>
                <Button variant="ghost" onClick={() => remove('variables', v.name)}>Delete</Button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <Card className="mt-4 p-4">
        <h2 className="mb-2 text-sm font-semibold">Add secret / variable</h2>
        <form onSubmit={create} className="flex flex-wrap gap-2">
          <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="secret">Secret</option>
            <option value="variable">Variable</option>
          </Select>
          <Input placeholder="NAME" value={name} onChange={(e) => setName(e.target.value)} required className="max-w-48" />
          <Input placeholder="Value" value={value} onChange={(e) => setValue(e.target.value)} required className="max-w-64" type={kind === 'secret' ? 'password' : 'text'} />
          <Button type="submit" variant="success">Save</Button>
        </form>
      </Card>
    </div>
  );
}
