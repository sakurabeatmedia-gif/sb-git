// App shell: global header (logo, search, + New menu, notifications bell
// with real unread count, avatar menu) + repo sidebar when inside a repo.
// Ronde 4: header menampilkan Sign in / Sign up untuk anon (GitHub
// parity) dan badge visibilitas repo dibaca dari data, bukan hardcode.
import { useEffect, useState, type ReactNode } from 'react';
import { api, getStoredUser, getToken, listOf, unwrapRepo, type Notification } from '../lib/api';
import { navigate, repoUrl, type Route } from '../lib/router';
import { useApi } from '../lib/hooks';
import { Button } from './ui';

function BellIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 16a2 2 0 0 0 2-2H6a2 2 0 0 0 2 2Zm.995-14.97A5.99 5.99 0 0 0 3 6.5c0 3.19-1.09 4.32-1.79 5.02-.42.42-.06 1.11.58 1.11h12.42c.64 0 1-.69.58-1.11-.7-.7-1.79-1.83-1.79-5.02a5.99 5.99 0 0 0-5.005-5.47Z" />
    </svg>
  );
}

function Logo() {
  return (
    <a href="#/" className="flex items-center gap-2 text-[#e6edf3]" aria-label="SB Git home">
      <span className="flex h-8 w-8 items-center justify-center rounded-md bg-[#1f6feb] text-sm font-bold text-white">SB</span>
      <span className="text-base font-semibold">SB Git</span>
    </a>
  );
}

export function useUnreadCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    // Anon tidak punya notifikasi — jangan panggil endpoint sia-sia.
    if (!getToken()) return;
    let alive = true;
    const load = () => {
      api<Record<string, unknown>>('/api/v1/notifications?unread=true')
        .then((r) => { if (alive) setCount(listOf<Notification>(r).length); })
        .catch(() => { /* bell stays at 0 when notifications are unavailable */ });
    };
    load();
    const id = setInterval(load, 60000);
    return () => { alive = false; clearInterval(id); };
  }, []);
  return count;
}

export function Shell({
  route, children, onLogout,
}: {
  route: Route; children: ReactNode; onLogout: () => void;
}) {
  const [search, setSearch] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const unread = useUnreadCount();
  const user = getStoredUser();
  const inRepo = route.name === 'repo';
  const repoOwner = inRepo ? route.owner : '';
  const repoName = inRepo ? route.repo : '';
  // Badge visibilitas dibaca dari detail repo (bukan hardcode "Public"):
  // repo privat anon tidak bisa dibaca jadi badge-nya hilang, bukan salah.
  const repoDetail = useApi(
    () => (inRepo ? api<Record<string, unknown>>(`/api/v1/repos/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}`) : Promise.resolve(null)),
    [inRepo, repoOwner, repoName],
  );
  const repoVisibility = unwrapRepo(repoDetail.data)?.visibility
    ?? (unwrapRepo(repoDetail.data)?.private ? 'private' : undefined);

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (search.trim()) navigate(`#/search?q=${encodeURIComponent(search.trim())}`);
  };

  return (
    <div className="min-h-screen bg-[#0d1117] text-[#e6edf3]">
      <header className="sticky top-0 z-20 border-b border-[#30363d] bg-[#010409]">
        <div className="flex items-center gap-3 px-4 py-2.5">
          <Logo />
          <form onSubmit={submitSearch} className="hidden min-w-0 flex-1 max-w-md sm:block">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Type / to search"
              aria-label="Search"
              className="w-full rounded-md border border-[#30363d] bg-[#0d1117] px-3 py-1.5 text-sm placeholder-[#7d8590] outline-none focus:border-[#58a6ff]"
            />
          </form>
          <div className="ml-auto flex items-center gap-2">
            {!user ? (
              <>
                <a href="#/login" className="rounded-md px-3 py-1.5 text-sm text-[#e6edf3] hover:bg-[#21262d]">Sign in</a>
                <a href="#/signup" className="rounded-md border border-[#30363d] bg-[#21262d] px-3 py-1.5 text-sm text-[#e6edf3] hover:bg-[#30363d]">Sign up</a>
              </>
            ) : (
              <>
            <div className="relative">
              <Button variant="ghost" onClick={() => setNewOpen((v) => !v)} aria-label="Create new">
                <span className="text-lg leading-none">+</span>
              </Button>
              {newOpen && (
                <div className="absolute right-0 top-full z-30 mt-1 w-56 rounded-md border border-[#30363d] bg-[#161b22] py-1 shadow-lg">
                  {[
                    ['New repository', '#/new'],
                    ['Import repository', '#/new?import=1'],
                    ['New gist', '#/gists'],
                    ['New organization', '#/new-org'],
                  ].map(([label, href]) => (
                    <a key={href} href={href} onClick={() => setNewOpen(false)} className="block px-3 py-2 text-sm text-[#e6edf3] hover:bg-[#21262d]">{label}</a>
                  ))}
                </div>
              )}
            </div>
            <a href="#/notifications" className="relative rounded-md p-2 text-[#e6edf3] hover:bg-[#21262d]" aria-label="Notifications">
              <BellIcon />
              {unread > 0 && (
                <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#1f6feb] px-1 text-[10px] font-bold text-white">
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </a>
            <div className="relative">
              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-[#30363d] text-sm font-semibold text-[#e6edf3]"
                aria-label="Account menu"
              >
                {(user?.username ?? '?').slice(0, 1).toUpperCase()}
              </button>
              {menuOpen && (
                <div className="absolute right-0 top-full z-30 mt-1 w-56 rounded-md border border-[#30363d] bg-[#161b22] py-1 shadow-lg">
                  <p className="border-b border-[#30363d] px-3 py-2 text-xs text-[#7d8590]">
                    Signed in as <span className="font-semibold text-[#e6edf3]">{user?.username ?? ''}</span>
                  </p>
                  {[
                    ['Your profile', `#/${encodeURIComponent(user?.username ?? '')}`],
                    ['Your repositories', '#/repositories'],
                    ['Your organizations', '#/orgs'],
                    ['Your gists', '#/gists'],
                    ['Your issues', '#/issues'],
                    ['Your pull requests', '#/pulls'],
                    ['Settings', '#/settings'],
                  ].map(([label, href]) => (
                    <a key={href} href={href} onClick={() => setMenuOpen(false)} className="block px-3 py-2 text-sm text-[#e6edf3] hover:bg-[#21262d]">{label}</a>
                  ))}
                  <button
                    type="button"
                    onClick={() => { setMenuOpen(false); onLogout(); }}
                    className="block w-full px-3 py-2 text-left text-sm text-[#e6edf3] hover:bg-[#21262d]"
                  >
                    Sign out
                  </button>
                </div>
              )}
            </div>
              </>
            )}
          </div>
        </div>
      </header>

      {inRepo && (
        <div className="border-b border-[#30363d] bg-[#0d1117]">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
            <a href={repoUrl(repoOwner, repoName)} className="text-lg font-semibold text-[#58a6ff]">
              {repoOwner} <span className="text-[#7d8590]">/</span> {repoName}
            </a>
            {repoVisibility && (
              <span className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-[#7d8590]">
                {repoVisibility === 'private' ? 'Private' : 'Public'}
              </span>
            )}
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-6xl px-4 py-6">{children}</main>

      <footer className="border-t border-[#30363d] py-4 text-center text-xs text-[#7d8590]">
        SB Git — self-hosted git hosting. No paid services, no third-party components.
      </footer>
    </div>
  );
}

export function RepoTabs({ owner, repo, active, counts, canAdmin }: { owner: string; repo: string; active: string; counts?: { issues?: number; pulls?: number }; canAdmin?: boolean }) {
  const tabs = [
    { label: 'Code', href: repoUrl(owner, repo), key: 'code' },
    { label: 'Issues', href: repoUrl(owner, repo, 'issues'), key: 'issues', count: counts?.issues },
    { label: 'Pull requests', href: repoUrl(owner, repo, 'pulls'), key: 'pulls', count: counts?.pulls },
    { label: 'Actions', href: repoUrl(owner, repo, 'actions'), key: 'actions' },
    { label: 'Projects', href: repoUrl(owner, repo, 'projects'), key: 'projects' },
    { label: 'Wiki', href: repoUrl(owner, repo, 'wiki'), key: 'wiki' },
    { label: 'Discussions', href: repoUrl(owner, repo, 'discussions'), key: 'discussions' },
    { label: 'Security', href: repoUrl(owner, repo, 'security'), key: 'security' },
    { label: 'Insights', href: repoUrl(owner, repo, 'insights'), key: 'insights' },
    // Tab baca tampil untuk semua orang (GitHub parity); Settings hanya
    // untuk Admin repo — pembaca/anon tidak pernah melihatnya.
    ...(canAdmin ? [{ label: 'Settings', href: repoUrl(owner, repo, 'settings'), key: 'settings' }] : []),
  ];
  return (
    <nav className="mb-4 flex gap-1 overflow-x-auto border-b border-[#30363d]">
      {tabs.map((t) => (
        <a
          key={t.key}
          href={t.href}
          className={`whitespace-nowrap px-3 py-2 text-sm ${
            active === t.key ? 'border-b-2 border-[#f778ba] font-semibold text-[#e6edf3]' : 'text-[#7d8590] hover:text-[#e6edf3]'
          }`}
        >
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 rounded-full bg-[#30363d] px-1.5 py-0.5 text-xs">{t.count}</span>}
        </a>
      ))}
    </nav>
  );
}
