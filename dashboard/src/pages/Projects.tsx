import { useState } from 'react';
import { api, listOf, type Project, type ProjectItem } from '../lib/api';
import { useApi } from '../lib/hooks';
import { Button, Card, Empty, ErrorBox, Input, Loading, PageTitle, Select } from '../components/ui';

const STATUSES = ['Todo', 'In Progress', 'Done'];

export function ProjectsPage({ owner, repo }: { owner: string; repo: string }) {
  const [title, setTitle] = useState('');
  const [msg, setMsg] = useState('');
  const [selected, setSelected] = useState<string | number | null>(null);
  const projects = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/projects`));
  const plist = listOf<Project>(projects.data);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const r = await api<Project>(`/api/v1/repos/${owner}/${repo}/projects`, { body: { title } });
      setTitle('');
      projects.reload();
      setSelected(r.id);
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  const current = plist.find((p) => p.id === selected) ?? plist[0];

  return (
    <div>
      <PageTitle title="Projects" subtitle={`${owner}/${repo} — boards and tables for issues, pull requests and drafts`} />
      {msg && <p className="mb-3 text-sm text-[#f85149]">{msg}</p>}
      <div className="grid gap-6 lg:grid-cols-3">
        <div>
          <h2 className="mb-2 text-base font-semibold">All projects</h2>
          {projects.loading && <Loading />}
          {projects.error && <ErrorBox err={projects.error} onRetry={projects.reload} />}
          <ul className="space-y-2">
            {plist.map((p) => (
              <li key={String(p.id)}>
                <button type="button" onClick={() => setSelected(p.id)} className={`w-full rounded-md border px-3 py-2 text-left text-sm ${current?.id === p.id ? 'border-[#58a6ff] bg-[#161b22]' : 'border-[#30363d] bg-[#161b22] hover:bg-[#21262d]'}`}>
                  {p.title}
                </button>
              </li>
            ))}
            {plist.length === 0 && !projects.loading && !projects.error && <li className="text-sm text-[#7d8590]">No projects yet.</li>}
          </ul>
          <Card className="mt-4 p-4">
            <h3 className="text-sm font-semibold">New project</h3>
            <form onSubmit={create} className="mt-2 flex gap-2">
              <Input placeholder="Project title" value={title} onChange={(e) => setTitle(e.target.value)} required />
              <Button type="submit" variant="success">Create</Button>
            </form>
          </Card>
        </div>
        <div className="lg:col-span-2">
          {current ? <ProjectBoard owner={owner} repo={repo} project={current} /> : <Empty title="Select a project" />}
        </div>
      </div>
    </div>
  );
}

function ProjectBoard({ owner, repo, project }: { owner: string; repo: string; project: Project }) {
  const [view, setView] = useState<'board' | 'table'>('board');
  const [draft, setDraft] = useState('');
  const [itemType, setItemType] = useState<'draft' | 'issue' | 'pr'>('draft');
  const [itemRef, setItemRef] = useState('');
  const [msg, setMsg] = useState('');
  const itemsRes = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}/projects/${project.id}/items`), [project.id]);
  const items = listOf<ProjectItem>(project.items ?? itemsRes.data);

  async function addItem(e: React.FormEvent) {
    e.preventDefault();
    try {
      const body: Record<string, unknown> = itemType === 'draft'
        ? { type: 'draft', title: draft }
        : { type: itemType, number: Number(itemRef) };
      await api(`/api/v1/repos/${owner}/${repo}/projects/${project.id}/items`, { body });
      setDraft(''); setItemRef('');
      itemsRes.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }
  async function move(item: ProjectItem, status: string) {
    try {
      await api(`/api/v1/repos/${owner}/${repo}/projects/${project.id}/items/${item.id}`, { method: 'PATCH', body: { status } });
      itemsRes.reload();
    } catch (err) { setMsg(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div>
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-base font-semibold">{project.title}</h2>
        <Select value={view} onChange={(e) => setView(e.target.value as typeof view)} aria-label="View">
          <option value="board">Board</option>
          <option value="table">Table</option>
        </Select>
      </div>
      {msg && <p className="mb-2 text-sm text-[#f85149]">{msg}</p>}
      {itemsRes.error && <ErrorBox err={itemsRes.error} onRetry={itemsRes.reload} />}
      {view === 'board' ? (
        <div className="grid gap-3 md:grid-cols-3">
          {STATUSES.map((s) => (
            <Card key={s} className="p-3">
              <h3 className="mb-2 text-sm font-semibold">{s}</h3>
              <ul className="space-y-2">
                {items.filter((i) => (i.status ?? i.column ?? 'Todo') === s).map((i) => (
                  <li key={String(i.id)} className="rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-sm">
                    <p>{i.title ?? `${i.type ?? ''} #${i.number ?? ''}`}</p>
                    <p className="text-xs text-[#7d8590]">{i.type ?? ''}{i.number ? ` #${i.number}` : ''}</p>
                    <div className="mt-1 flex gap-1">
                      {STATUSES.filter((x) => x !== s).map((x) => (
                        <button key={x} type="button" onClick={() => move(i, x)} className="text-xs text-[#58a6ff] hover:underline">→ {x}</button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          ))}
        </div>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr className="border-b border-[#30363d] text-[#7d8590]"><th className="px-3 py-2">Title</th><th className="px-3 py-2">Type</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Move to</th></tr></thead>
            <tbody>
              {items.map((i) => (
                <tr key={String(i.id)} className="border-t border-[#21262d]">
                  <td className="px-3 py-2">{i.title ?? `${i.type ?? ''} #${i.number ?? ''}`}</td>
                  <td className="px-3 py-2">{i.type ?? ''}</td>
                  <td className="px-3 py-2">{i.status ?? i.column ?? 'Todo'}</td>
                  <td className="px-3 py-2">
                    <Select value={i.status ?? 'Todo'} onChange={(e) => move(i, e.target.value)}>
                      {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </Select>
                  </td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={4} className="px-3 py-4 text-center text-[#7d8590]">No items yet.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}
      <Card className="mt-4 p-4">
        <h3 className="text-sm font-semibold">Add item</h3>
        <form onSubmit={addItem} className="mt-2 flex flex-wrap gap-2">
          <Select value={itemType} onChange={(e) => setItemType(e.target.value as typeof itemType)}>
            <option value="draft">Draft</option>
            <option value="issue">Issue</option>
            <option value="pr">Pull request</option>
          </Select>
          {itemType === 'draft'
            ? <Input placeholder="Draft title" value={draft} onChange={(e) => setDraft(e.target.value)} required className="max-w-xs" />
            : <Input placeholder={itemType === 'issue' ? 'Issue number' : 'PR number'} value={itemRef} onChange={(e) => setItemRef(e.target.value)} required className="max-w-32" />}
          <Button type="submit">Add</Button>
        </form>
      </Card>
    </div>
  );
}
