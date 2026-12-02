// Hash router. Every page has its own URL, e.g. #/owner/repo/issues,
// #/notifications, #/settings — the backend serves index.html for all
// of them, so refresh and back-button behaviour just work.
import { useEffect, useState } from 'react';

export type Route =
  | { name: 'home' }
  | { name: 'login' }
  | { name: 'signup' }
  | { name: 'repositories' }
  | { name: 'new' }
  | { name: 'newOrg' }
  | { name: 'explore' }
  | { name: 'notifications' }
  | { name: 'settings'; section?: string }
  | { name: 'search'; q: string }
  | { name: 'gists' }
  | { name: 'gist'; id: string }
  | { name: 'issues' }
  | { name: 'pulls' }
  | { name: 'org'; org: string; page: string }
  | { name: 'orgsList' }
  | { name: 'guide' }
  | { name: 'profile'; username: string; tab: string }
  | { name: 'repo'; owner: string; repo: string; tab: string; sub?: string };

export const REPO_TABS = [
  'code', 'issues', 'pulls', 'actions', 'projects', 'wiki',
  'discussions', 'security', 'insights', 'settings', 'releases',
  'commits', 'branches', 'tags', 'compare', 'file', 'blob', 'upload',
] as const;

export function parseRoute(hash: string): Route {
  const raw = (hash.startsWith('#') ? hash.slice(1) : hash) || '/';
  const [pathPart, queryPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const query = new URLSearchParams(queryPart ?? '');
  if (parts.length === 0) return { name: 'home' };
  const [a, b, c, d] = parts.map((p) => decodeURIComponent(p));
  if (a === 'login') return { name: 'login' };
  if (a === 'signup') return { name: 'signup' };
  if (a === 'repositories') return { name: 'repositories' };
  if (a === 'new') return { name: 'new' };
  if (a === 'explore') return { name: 'explore' };
  if (a === 'notifications') return { name: 'notifications' };
  if (a === 'settings') return { name: 'settings', section: b };
  if (a === 'search') return { name: 'search', q: query.get('q') ?? '' };
  if (a === 'gists') return b ? { name: 'gist', id: b } : { name: 'gists' };
  if (a === 'issues') return { name: 'issues' };
  if (a === 'pulls') return { name: 'pulls' };
  if (a === 'orgs' && b) {
    if (c === 'new') return { name: 'newOrg' };
    return { name: 'org', org: b, page: c ?? 'overview' };
  }
  if (a === 'orgs') return { name: 'orgsList' };
  if (a === 'new-org') return { name: 'newOrg' };
  if (a === 'guide') return { name: 'guide' };
  if (a && b) {
    // #/:owner/:repo[/tab[/sub...]]
    const tab = c ?? 'code';
    const sub = d ? parts.slice(3).map((p) => decodeURIComponent(p)).join('/') : undefined;
    return { name: 'repo', owner: a, repo: b, tab, sub };
  }
  if (a) return { name: 'profile', username: a, tab: query.get('tab') ?? 'overview' };
  return { name: 'home' };
}

export function useHashRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash || '#/');
  useEffect(() => {
    const onChange = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return parseRoute(hash);
}

export function navigate(path: string) {
  window.location.hash = path.startsWith('#') ? path.slice(1) : path;
}

export function repoUrl(owner: string, repo: string, tab = '', sub = ''): string {
  let u = `#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (tab && tab !== 'code') u += `/${tab}`;
  if (sub) u += `/${sub.split('/').map(encodeURIComponent).join('/')}`;
  return u;
}
