// SB Git dashboard — multi-page, hash-routed. Every page talks to the
// real backend API; there is no mock data anywhere in this dashboard.
import { useState } from 'react';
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
import { RepoTabs, Shell } from './components/layout';
import { clearSession, getToken, api, type Repo } from './lib/api';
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

function RepoPage({ route }: { route: Extract<Route, { name: 'repo' }> }) {
  const { owner, repo, tab, sub } = route;
  const detail = useApi(() => api<Repo>(`/api/v1/repos/${owner}/${repo}`), [owner, repo]);
  const counts = detail.data
    ? { issues: detail.data.open_issues ?? detail.data.open_issues_count, pulls: detail.data.open_prs ?? detail.data.open_prs_count }
    : undefined;

  let content: React.ReactNode = null;
  const fileQuery = new URLSearchParams(window.location.hash.split('?')[1] ?? '');

  switch (tab) {
    case 'code':
      content = <RepoCode owner={owner} repo={repo} />;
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
      content = <UploadFiles owner={owner} repo={repo} ref={fileQuery.get('ref') ?? 'main'} path={fileQuery.get('path') ?? ''} />;
      break;
    case 'file':
    case 'blob': {
      const parts = (sub ?? '').split('/');
      const mode = parts[0] as 'view' | 'new' | 'edit' | 'delete';
      if (mode === 'new') {
        content = <FileView owner={owner} repo={repo} ref={fileQuery.get('ref') ?? 'main'} path={fileQuery.get('path') ?? 'new-file.txt'} mode="new" />;
      } else {
        const ref = parts[1] ?? 'main';
        const path = parts.slice(2).join('/');
        content = <FileView owner={owner} repo={repo} ref={ref} path={path} mode={mode === 'edit' || mode === 'delete' ? mode : 'view'} />;
      }
      break;
    }
    default:
      content = <RepoCode owner={owner} repo={repo} />;
  }

  return (
    <>
      <RepoTabs owner={owner} repo={repo} active={tab === 'file' || tab === 'blob' || tab === 'upload' ? 'code' : tab} counts={counts} />
      {content}
    </>
  );
}

export default function App() {
  const [authed, setAuthed] = useState<boolean>(() => getToken() !== null);
  const route = useHashRoute();

  function logout() {
    clearSession();
    setAuthed(false);
    window.location.hash = '#/login';
  }

  if (!authed) {
    return <Login mode={route.name === 'signup' ? 'signup' : 'login'} onLoggedIn={() => setAuthed(true)} />;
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
          case 'profile': return <ProfilePage username={route.username} tab={route.tab} />;
          case 'repo': return <RepoPage route={route} />;
          case 'login':
          case 'signup': return <Home />;
          default: return <NotFound route={route} />;
        }
      })()}
    </Shell>
  );
}
