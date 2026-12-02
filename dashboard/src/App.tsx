// SB Git dashboard — multi-page, hash-routed. Every page talks to the
// real backend API; there is no mock data anywhere in this dashboard.
//
// Ronde 4: login wall total dicabut. Rute publik (home, explore, profil,
// repo + semua tab bacanya, org, gists baca, search, guide) bisa dibuka
// tanpa login — seperti GitHub, login hanya diminta saat aksi tulis
// (buat repo, settings, notifikasi, star/fork/komentar, push).
import { useEffect, useState } from 'react';
import Login from './pages/Login';
import Home from './pages/Home';
import Repositories from './pages/Repositories';
import NewRepo from './pages/NewRepo';
import RepoCode from './pages/RepoCode';
import FileView from './pages/FileView';
import UploadFiles from './pages/UploadFiles';
import { BranchesTagsPage, CommitsPage, ComparePage } from './pages/GitPages';
import { IssueDetailPage, IssuesPage, NewIssuePage } from './pages/Issues';
import { NewPullPage, PullDetailPage, PullsPage } from './pages/Pulls';
import { ActionsPage, RunDetailPage } from './pages/Actions';
import { ProjectsPage } from './pages/Projects';
import { WikiPageView } from './pages/Wiki';
import { DiscussionDetailPage, DiscussionsPage } from './pages/Discussions';
import { GistDetailPage, GistsPage } from './pages/Gists';
import { SecurityPage } from './pages/Security';
import { InsightsPage } from './pages/Insights';
import RepoSettingsPage from './pages/RepoSettings';
import { ReleasesPage } from './pages/Releases';
import ProfilePage from './pages/Profile';
import ExplorePage from './pages/Explore';
import NotificationsPage from './pages/Notifications';
import AccountSettingsPage from './pages/AccountSettings';
import SearchPage, { GlobalIssuesPage, GlobalPullsPage } from './pages/Search';
import { NewOrgPage, OrgPage, OrgsListPage } from './pages/Orgs';
import GuideSection from './pages/Guide';
import { RepoTabs, Shell } from './components/layout';
import { canAdminRole, clearSession, getStoredUser, getToken, needsAdminProbe, probeRepoAdmin, repoViewerRole, unwrapRepo, api } from './lib/api';
import { useHashRoute, type Route } from './lib/router';
import { useApi } from './lib/hooks';
import { Card } from './components/ui';

function NotFound({ route }: { route: Route }) {
  return (
    <Card className="p-6 text-center">
      <p className="text-sm font-semibold">Page not found</p>
      <p className="mt-1 text-sm text-[#7d8590]">No page matches this URL ({JSON.stringify(route.name)}). <a href="#/">Go home</a>.</p>
    </Card>
  );
}

/**
 * Rute yang memang butuh login. Semua rute lain terbuka untuk anon.
 * Di dalam repo, hanya aksi tulis yang butuh auth: settings, buat
 * issue/PR baru, buat/edit/hapus file, upload. Tab baca (code, issues,
 * pulls, actions, projects, wiki, discussions, security, insights,
 * releases, commits, branches, tags, compare, lihat file) terbuka.
 */
export function routeNeedsAuth(route: Route): boolean {
  switch (route.name) {
    case 'new':
    case 'newOrg':
    case 'notifications':
    case 'settings':
    case 'repositories':
    case 'issues':
    case 'pulls':
      return true;
    case 'repo': {
      if (route.tab === 'settings' || route.tab === 'upload') return true;
      if ((route.tab === 'issues' || route.tab === 'pulls') && route.sub === 'new') return true;
      if (route.tab === 'file' || route.tab === 'blob') {
        const mode = (route.sub ?? '').split('/')[0];
        if (mode === 'new' || mode === 'edit' || mode === 'delete') return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function RepoPage({ route }: { route: Extract<Route, { name: 'repo' }> }) {
  const { owner, repo, tab, sub } = route;
  const detail = useApi(() => api<Record<string, unknown>>(`/api/v1/repos/${owner}/${repo}`), [owner, repo]);
  const me = getStoredUser();
  const r = unwrapRepo(detail.data);
  const counts = r
    ? { issues: r.open_issues ?? r.open_issues_count, pulls: r.open_prs ?? r.open_prs_count }
    : undefined;
  // Peran Admin efektif: `viewer_role` kasar ("member"/"collaborator")
  // bisa menyembunyikan Admin eksplisit (anggota org + collaborator
  // Admin, atau kolaborator Admin repo personal) — probe Admin-only
  // bila perlu (needsAdminProbe/probeRepoAdmin di lib/api.ts). Probe
  // TIDAK jalan untuk anon/pemilik/pembaca, dan 404-nya fail-closed
  // (tombol Settings tetap tersembunyi). Sekali probe lolos, Admin
  // berlaku juga untuk link "Edit About" di RepoCode (prop di bawah).
  const adminProbe = useApi(
    () => (needsAdminProbe(detail.data, me) ? probeRepoAdmin(owner, repo) : Promise.resolve(false)),
    [owner, repo, detail.data, me?.username],
  );
  const canAdmin = canAdminRole(repoViewerRole(detail.data, owner, me)) || adminProbe.data === true;

  let content: React.ReactNode = null;
  const fileQuery = new URLSearchParams(window.location.hash.split('?')[1] ?? '');

  switch (tab) {
    case 'code':
      content = <RepoCode owner={owner} repo={repo} canAdminProbe={adminProbe.data === true} />;
      break;
    case 'issues': {
      if (sub === 'new') content = <NewIssuePage owner={owner} repo={repo} />;
      else if (sub && /^\d+$/.test(sub)) content = <IssueDetailPage owner={owner} repo={repo} number={Number(sub)} />;
      else content = <IssuesPage owner={owner} repo={repo} />;
      break;
    }
    case 'pulls': {
      if (sub === 'new') content = <NewPullPage owner={owner} repo={repo} />;
      else if (sub && /^\d+$/.test(sub)) content = <PullDetailPage owner={owner} repo={repo} number={Number(sub)} />;
      else content = <PullsPage owner={owner} repo={repo} />;
      break;
    }
    case 'actions': {
      const m = sub?.match(/^runs\/(.+)$/);
      if (m) content = <RunDetailPage owner={owner} repo={repo} id={m[1]} />;
      else content = <ActionsPage owner={owner} repo={repo} />;
      break;
    }
    case 'projects':
      content = <ProjectsPage owner={owner} repo={repo} />;
      break;
    case 'wiki':
      content = <WikiPageView owner={owner} repo={repo} page={sub} />;
      break;
    case 'discussions': {
      if (sub) content = <DiscussionDetailPage owner={owner} repo={repo} id={sub} />;
      else content = <DiscussionsPage owner={owner} repo={repo} />;
      break;
    }
    case 'security':
      content = <SecurityPage owner={owner} repo={repo} />;
      break;
    case 'insights':
      content = <InsightsPage owner={owner} repo={repo} />;
      break;
    case 'settings':
      content = <RepoSettingsPage owner={owner} repo={repo} section={sub} />;
      break;
    case 'releases':
      content = <ReleasesPage owner={owner} repo={repo} />;
      break;
    case 'commits':
      content = <CommitsPage owner={owner} repo={repo} sha={sub} />;
      break;
    case 'branches':
    case 'tags':
      content = <BranchesTagsPage owner={owner} repo={repo} />;
      break;
    case 'compare':
      content = <ComparePage owner={owner} repo={repo} range={sub ?? ''} />;
      break;
    case 'upload':
      content = <UploadFiles owner={owner} repo={repo} ref={fileQuery.get('ref') ?? 'main'} path={fileQuery.get('path') ?? ''} highlightFolder={fileQuery.get('folder') === '1'} />;
      break;
    case 'file':
    case 'blob': {
      const parts = (sub ?? '').split('/');
      // Ronde 5: URL blob adalah /blob/<ref>/<path> (tanpa segmen mode)
      // — sebelumnya App membaca parts[0] ('main') sebagai mode dan
      // parts[1] sebagai ref, sehingga klik nama file selalu 404.
      if (tab === 'blob') {
        const ref = parts[0] || 'main';
        const path = parts.slice(1).join('/');
        content = <FileView key={`blob-${ref}-${path}`} owner={owner} repo={repo} ref={ref} path={path} mode="view" />;
        break;
      }
      const mode = parts[0] as 'view' | 'new' | 'edit' | 'delete';
      if (mode === 'new') {
        // Ronde 5 (P0): query `path=` adalah DIREKTORI saat ini ('' di
        // root). `??` tidak menolong untuk string kosong — pakai `||`
        // dan gabungkan dengan nama default yang bisa diedit di editor.
        const dir = (fileQuery.get('path') || '').replace(/^\/+|\/+$/g, '');
        const newPath = dir ? `${dir}/new-file.txt` : 'new-file.txt';
        // `key` memaksa mount baru tiap kali target berubah — tanpa ini
        // React memakai ulang instance FileView dan state filePath/konten
        // dari file sebelumnya bisa terbawa ke file baru.
        content = <FileView key={`new-${newPath}-${fileQuery.get('ref') || 'main'}`} owner={owner} repo={repo} ref={fileQuery.get('ref') || 'main'} path={newPath} mode="new" />;
      } else {
        const ref = parts[1] ?? 'main';
        const path = parts.slice(2).join('/');
        content = <FileView key={`file-${mode}-${ref}-${path}`} owner={owner} repo={repo} ref={ref} path={path} mode={mode === 'edit' || mode === 'delete' ? mode : 'view'} />;
      }
      break;
    }
    default:
      content = <RepoCode owner={owner} repo={repo} canAdminProbe={adminProbe.data === true} />;
  }

  return (
    <>
      <RepoTabs owner={owner} repo={repo} active={tab === 'file' || tab === 'blob' || tab === 'upload' ? 'code' : tab} counts={counts} canAdmin={canAdmin} />
      {content}
    </>
  );
}

export default function App() {
  const [authed, setAuthed] = useState<boolean>(() => getToken() !== null);
  const route = useHashRoute();

  // Anon yang membuka langsung URL rute auth (mis. #/new): ingat tujuan
  // supaya sesudah login kembali ke sana, bukan ke home.
  useEffect(() => {
    if (!authed && routeNeedsAuth(route)) {
      try {
        const hash = window.location.hash || '#/';
        if (hash !== '#/login' && hash !== '#/signup') sessionStorage.setItem('sbgit_return_to', hash);
      } catch { /* storage unavailable */ }
    }
  }, [authed, route]);

  function logout() {
    clearSession();
    setAuthed(false);
    window.location.hash = '#/login';
  }

  // Rute login/signup selalu menampilkan form login, apa pun statusnya.
  // Rute yang butuh auth menampilkan form login bila belum masuk
  // (dengan catatan "Sign in to continue"); sisanya dirender apa adanya.
  if (route.name === 'login' || route.name === 'signup' || (!authed && routeNeedsAuth(route))) {
    return (
      <Login
        mode={route.name === 'signup' ? 'signup' : 'login'}
        onLoggedIn={() => setAuthed(true)}
        notice={!authed && routeNeedsAuth(route) ? 'Sign in to continue to this page.' : undefined}
      />
    );
  }

  return (
    <Shell route={route} onLogout={logout}>
      {(() => {
        switch (route.name) {
          case 'home': return <Home />;
          case 'repositories': return <Repositories />;
          case 'new': return <NewRepo />;
          case 'newOrg': return <NewOrgPage />;
          case 'explore': return <ExplorePage />;
          case 'notifications': return <NotificationsPage />;
          case 'settings': return <AccountSettingsPage section={route.section} />;
          case 'search': return <SearchPage q={route.q} />;
          case 'gists': return <GistsPage />;
          case 'gist': return <GistDetailPage id={route.id} />;
          case 'issues': return <GlobalIssuesPage />;
          case 'pulls': return <GlobalPullsPage />;
          case 'org': return <OrgPage org={route.org} page={route.page} />;
          case 'orgsList': return <OrgsListPage />;
          case 'guide': return <GuideSection />;
          case 'profile': return <ProfilePage username={route.username} tab={route.tab} />;
          case 'repo': return <RepoPage route={route} />;
          default: return <NotFound route={route} />;
        }
      })()}
    </Shell>
  );
}
