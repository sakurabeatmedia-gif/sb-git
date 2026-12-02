// SB Git dashboard API client — implements docs/API-CONTRACT.md exactly.
// Same-origin by default: Vite dev proxies /api to the backend on 3001,
// and in production the backend serves dashboard/dist at /.
export const API_URL =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') || '';

const TOKEN_KEY = 'sbgit_token';
const USER_KEY = 'sbgit_user';

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * True bila error ini adalah 404 generik "route tidak ada" dari backend.
 * Backend membedakan dua macam 404 (lihat backend/src/index.ts dan
 * backend/src/collab-shared.ts):
 *  (a) route memang tidak ada — catch-all menjawab body generik persis
 *      {"error":"Not found"} (mis. GET /api/v1/typo);
 *  (b) resource tidak ada / pemanggil tidak berhak — body SPESIFIK,
 *      mis. "Repository not found", "repository not found: owner/repo",
 *      "organisation not found: slug", "User not found", "Domain not found".
 * Hanya (a) yang boleh dilabeli "Belum tersedia di backend". 404 lain
 * adalah resource yang tidak ditemukan, bukan endpoint yang belum ada.
 * Pesan fallback parseError ("Request failed (404)", tanpa body error)
 * juga BUKAN (a), jadi ikut tergolong resource-tidak-ditemukan.
 */
export function isGenericRouteNotFound(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status !== 404) return false;
  return typeof err.message === 'string' && err.message.trim().toLowerCase() === 'not found';
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
export function getStoredUser(): User | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as User) : null;
  } catch {
    return null;
  }
}
export function setSession(token: string, user: User) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}
export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

async function parseError(res: Response): Promise<ApiError> {
  let body: unknown = null;
  let message = `Request failed (${res.status})`;
  try {
    body = await res.json();
    if (body && typeof body === 'object' && 'error' in body && typeof (body as { error: unknown }).error === 'string') {
      message = (body as { error: string }).error;
    }
  } catch {
    /* ignore */
  }
  return new ApiError(res.status, message, body);
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  form?: boolean;
  /** Skip auth header (public endpoints / login). */
  public?: boolean;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (!opts.form && opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (!opts.public) {
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.form ? (opts.body as FormData) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, e instanceof Error ? `Network error: ${e.message} — is the backend running?` : 'Network error');
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

/** Fetch raw text (file blobs, logs). */
export async function apiText(path: string): Promise<string> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${API_URL}${path}`, { headers });
  if (!res.ok) throw await parseError(res);
  return res.text();
}

/** Fetch raw bytes (artifact downloads). */
export async function apiBlob(path: string): Promise<Blob> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${API_URL}${path}`, { headers });
  if (!res.ok) throw await parseError(res);
  return res.blob();
}

// ---- Types (API-CONTRACT.md) ----

export interface User {
  id?: string;
  username: string;
  email?: string;
  name?: string;
  bio?: string;
  location?: string;
  website?: string;
  company?: string;
  avatar_url?: string;
  followers_count?: number;
  following_count?: number;
  public_repos?: number;
  is_admin?: boolean;
  created_at?: string;
}

export interface Repo {
  name: string;
  full_name?: string;
  owner?: string | { username: string };
  description?: string;
  visibility?: 'public' | 'private';
  private?: boolean;
  default_branch?: string;
  stars?: number;
  stars_count?: number;
  forks?: number;
  forks_count?: number;
  watchers?: number;
  watchers_count?: number;
  open_issues?: number;
  open_issues_count?: number;
  open_prs?: number;
  open_prs_count?: number;
  topics?: string[];
  website?: string;
  homepage?: string;
  language?: string;
  languages?: Record<string, number> | { name: string; percent: number }[];
  license?: string;
  forked_from?: string;
  created_at?: string;
  updated_at?: string;
  pushed_at?: string;
  pinned?: boolean;
  position?: number;
  /** Peran viewer di repo ini, bila backend mengirimkannya (ronde 4).
   * Nilai yang dikenal: Admin / Maintain / Write / Triage / Read
   * (backend juga bisa mengirim 'owner' / 'member' / 'collaborator' /
   * 'reader' gaya kasar — 'member'/'collaborator' bisa menyembunyikan
   * Admin efektif, lihat needsAdminProbe di bawah). */
  viewer_role?: string | null;
  starred?: boolean;
  watched?: boolean;
  /** R-8 (parity/repo): repo diarsipkan — read-only. */
  archived?: boolean;
  /** R-7 (parity/repo): repo template — bisa dipakai POST .../generate. */
  is_template?: boolean;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'blob' | 'tree' | string;
  size?: number;
  mode?: string;
  /** Commit terakhir yang menyentuh entri ini (ronde 5). */
  last_commit?: { sha: string; message: string; author_name: string; date: string };
}

/** Kontributor dari GET .../insights/contributors. */
export interface Contributor {
  name: string;
  email?: string;
  commits: number;
  last_commit?: string;
}

export interface Commit {
  sha: string;
  message: string;
  author?: string;
  author_name?: string;
  author_email?: string;
  author_date?: string;
  committer?: string;
  committer_date?: string;
  date?: string;
  committed_at?: string;
  additions?: number;
  deletions?: number;
  files?: { path: string; additions?: number; deletions?: number; status?: string }[];
  parents?: string[];
}

export interface Issue {
  number: number;
  id?: string;
  title: string;
  body?: string;
  state: 'open' | 'closed';
  author?: string;
  user?: string;
  assignees?: string[];
  labels?: (string | { name: string; color?: string })[];
  milestone?: string | { title: string } | null;
  comments_count?: number;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string;
  close_reason?: string;
}

export interface IssueComment {
  id?: string;
  body: string;
  author?: string;
  user?: string;
  created_at?: string;
}

export interface PullRequest {
  id?: string;
  number: number;
  title: string;
  body?: string;
  state: 'open' | 'closed' | 'merged';
  draft?: boolean;
  base?: string;
  head?: string;
  base_branch?: string;
  head_branch?: string;
  author?: string;
  mergeable?: boolean;
  mergeable_state?: string;
  merge_blocked_reason?: string;
  created_at?: string;
  updated_at?: string;
}

export interface RepoTemplate {
  name: string;
  about?: string;
  title?: string;
  labels?: string[];
  assignees?: string[];
  path: string;
  body?: string;
  is_form?: boolean;
}

export interface Workflow {
  name: string;
  path?: string;
  state?: string;
  created_at?: string;
}

export interface WorkflowRun {
  id: string | number;
  workflow?: string;
  workflow_name?: string;
  status: string;
  conclusion?: string | null;
  ref?: string;
  branch?: string;
  event?: string;
  created_at?: string;
  updated_at?: string;
  jobs?: Job[];
  logs?: string;
}

export interface Job {
  id?: string | number;
  name: string;
  status: string;
  conclusion?: string | null;
  steps?: { name: string; status: string; conclusion?: string | null; logs?: string }[];
}

export interface Notification {
  id: string | number;
  title?: string;
  subject?: string;
  reason?: string;
  repo?: string;
  repository?: string;
  read?: boolean;
  unread?: boolean;
  done?: boolean;
  saved?: boolean;
  created_at?: string;
  url?: string;
}

export interface ActivityItem {
  id?: string | number;
  type: string;
  actor?: string;
  repo?: string;
  title?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface Gist {
  id: string;
  description?: string;
  public?: boolean;
  files?: Record<string, { content?: string; filename?: string }> | { filename: string; content?: string }[];
  owner?: string;
  stars?: number;
  forks?: number;
  created_at?: string;
  updated_at?: string;
}

export interface Discussion {
  id: string | number;
  number?: number;
  title: string;
  body?: string;
  category?: string;
  author?: string;
  answer_id?: string | number | null;
  upvotes?: number;
  comments_count?: number;
  created_at?: string;
}

export interface Project {
  id: string | number;
  title: string;
  description?: string;
  items?: ProjectItem[];
  created_at?: string;
}

export interface ProjectItem {
  id: string | number;
  title?: string;
  type?: 'issue' | 'pr' | 'draft';
  item_type?: 'issue' | 'pr' | 'draft';
  number?: number;
  issue_number?: number;
  pr_number?: number;
  issue_title?: string;
  pr_title?: string;
  issue_repo_owner?: string;
  issue_repo_name?: string;
  pr_repo_owner?: string;
  pr_repo_name?: string;
  status?: string;
  column?: string;
  body?: string;
}

/** Preferensi notifikasi email + status SMTP (ronde 6, P1-B). */
export interface EmailPrefs {
  email_enabled: boolean;
  events: Record<string, boolean>;
  smtp_configured: boolean;
  available_events: { key: string; label: string }[];
}

export interface SmtpStatus {
  configured: boolean;
  source: 'db' | 'env' | 'none';
}

export interface SmtpConfig extends SmtpStatus {
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string;
  from?: string;
  has_password?: boolean;
  editable?: boolean;
}

export interface EmailDelivery {
  id: string | number;
  to_email?: string;
  subject?: string;
  status: 'sent' | 'failed' | 'skipped_no_smtp' | 'skipped_disabled';
  error?: string;
  created_at?: string;
  notification_title?: string;
}

export interface WikiPage {
  title?: string;
  name?: string;
  slug?: string;
  content?: string;
  updated_at?: string;
}

export interface Org {
  name: string;
  login?: string;
  slug?: string;
  description?: string;
  members_count?: number;
  repos_count?: number;
  /** Peran viewer di org ini, bila backend mengirimkannya (ronde 4). */
  viewer_role?: string | null;
  /** Daftar anggota {username, role} dari GET /api/v1/orgs/:slug. */
  members?: { username: string; role?: string }[];
  created_at?: string;
}

export interface PatToken {
  id: string | number;
  name: string;
  scopes?: string[];
  expires_at?: string | null;
  created_at?: string;
  last_used_at?: string | null;
}

export interface SshKey {
  id: string | number;
  title: string;
  key?: string;
  fingerprint?: string;
  created_at?: string;
}

export interface Label {
  id?: string | number;
  name: string;
  color?: string;
  description?: string;
}

export interface Milestone {
  id?: string | number;
  title: string;
  description?: string;
  due_on?: string | null;
  state?: string;
  open_issues?: number;
  closed_issues?: number;
}

export interface Release {
  id: string | number;
  tag_name: string;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  created_at?: string;
  assets?: { id: string | number; name: string; size?: number }[];
}

export interface Branch {
  name: string;
  sha?: string;
  protected?: boolean;
}

export interface Tag {
  name: string;
  sha?: string;
  message?: string;
  date?: string;
}

export interface SearchResult {
  repos?: Repo[];
  issues?: Issue[];
  pulls?: PullRequest[];
  users?: User[];
  code?: { path: string; repo?: string; matches?: string[] }[];
  total?: number;
}

// ---- Helpers ----

export function repoOwner(r: Repo): string {
  if (typeof r.owner === 'string') return r.owner;
  if (r.owner && typeof r.owner === 'object') return r.owner.username;
  return (r.full_name ?? '').split('/')[0] ?? '';
}
export function repoName(r: Repo): string {
  return r.name ?? (r.full_name ?? '').split('/')[1] ?? '';
}
export function repoFull(r: Repo): string {
  return r.full_name ?? `${repoOwner(r)}/${repoName(r)}`;
}
export function starCount(r: Repo): number {
  return r.stars ?? r.stars_count ?? 0;
}
/** Tanggal commit: backend git memakai author_date/committer_date. */
export function commitDate(c: Commit): string | undefined {
  return c.date ?? c.committed_at ?? c.author_date ?? c.committer_date;
}
export function forkCount(r: Repo): number {
  return r.forks ?? r.forks_count ?? 0;
}
export function labelName(l: string | { name: string }): string {
  return typeof l === 'string' ? l : l.name;
}
export function labelColor(l: string | { name: string; color?: string }): string | undefined {
  return typeof l === 'string' ? undefined : l.color;
}
export function listOf<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (v && typeof v === 'object') {
    // Most list endpoints wrap rows in a single key ({issues: [...]}).
    // Return the first array-valued property, whatever its name is.
    for (const value of Object.values(v as Record<string, unknown>)) {
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

// ---- Public-read helpers (ronde 4: login wall dicabut) ----

/**
 * Detail repo dari backend terbungkus `{ repo: {...} }` (lihat
 * backend/src/routes/repos.ts GET /:owner/:repo); beberapa endpoint
 * lain mengembalikan repo telanjang. Terima keduanya.
 */
export function unwrapRepo(data: unknown): Repo | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { repo?: unknown };
  if (d.repo && typeof d.repo === 'object') return d.repo as Repo;
  return data as Repo;
}

/**
 * Kebanyakan endpoint detail backend membungkus hasil dalam satu kunci
 * ({user}, {issue}, {pull}, {discussion}, {gist}, {run}, {commit}).
 * Ambil isi bungkus itu; bila respons sudah telanjang, pakai apa adanya.
 */
export function unwrap<T>(data: unknown, key: string): T | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d[key] && typeof d[key] === 'object') return d[key] as T;
  return data as T;
}

/** Wiki: GET /wiki/:page mengembalikan {page, content} — padankan ke WikiPage. */
export function unwrapWikiPage(data: unknown): WikiPage | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { page?: unknown; content?: unknown; title?: unknown };
  return {
    title: typeof d.title === 'string' ? d.title : typeof d.page === 'string' ? d.page : undefined,
    name: typeof d.page === 'string' ? d.page : undefined,
    slug: typeof d.page === 'string' ? d.page : undefined,
    content: typeof d.content === 'string' ? d.content : undefined,
  };
}

/** Normalisasi peran viewer ke bentuk GitHub: Admin / Maintain / Write / Triage / Read. */
export function normalizeRole(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  switch (raw.toLowerCase()) {
    case 'admin':
    case 'owner':
      return 'Admin';
    case 'maintain':
    case 'maintainer':
      return 'Maintain';
    case 'write':
      return 'Write';
    case 'triage':
      return 'Triage';
    case 'member':
    case 'read':
      return 'Read';
    default:
      return null;
  }
}

/**
 * Peran viewer di sebuah repo, dari data apa pun yang tersedia.
 * Prioritas: (1) `viewer_role` dari respons API (top-level atau di
 * dalam `{repo}`) — ditambahkan pekerja backend ronde 4; (2) fallback
 * lokal: pemilik personal repo adalah Admin; (3) null = hanya baca
 * (anon atau pembaca tanpa peran). Toleran bila viewer_role belum ada.
 */
export function repoViewerRole(detailData: unknown, owner: string, me: User | null): string | null {
  const d = (detailData ?? {}) as { viewer_role?: unknown; repo?: { viewer_role?: unknown } };
  const fromApi = normalizeRole(d.viewer_role ?? d.repo?.viewer_role);
  if (fromApi) return fromApi;
  // Fallback lokal: perbandingan case-insensitive (ronde 5 — audit
  // menemukan owner `FIKRI` vs username `fikri` bisa kehilangan peran
  // bila backend berhenti mengirim viewer_role).
  if (me && me.username.toLowerCase() === owner.toLowerCase()) return 'Admin';
  return null;
}

/** `viewer_role` mentah dari respons detail repo (top-level atau di `{repo}`). */
export function rawViewerRole(detailData: unknown): string | null {
  const d = (detailData ?? {}) as { viewer_role?: unknown; repo?: { viewer_role?: unknown } };
  const raw = d.viewer_role ?? d.repo?.viewer_role;
  return typeof raw === 'string' && raw ? raw.toLowerCase() : null;
}

/**
 * Apakah peran Admin viewer perlu dicek lewat probe Admin-only?
 * `viewer_role` backend adalah kategori KASAR: "member" (anggota org)
 * dan "collaborator" (kolaborator eksplisit / anggota tim di luar org)
 * tidak membedakan peran efektif di dalam repo — anggota org yang
 * memegang collaborator Admin eksplisit (jalur migrasi 3b, backend
 * `roleFor()` di collab-shared.ts sudah max(org, collaborator)) atau
 * Admin lewat tim tetap terbaca "member", dan kolaborator Admin repo
 * personal tetap terbaca "collaborator". Tanpa probe, keduanya
 * kehilangan tombol Settings walau API mengizinkan. "owner" sudah
 * Admin, "reader"/null tidak punya grant apa pun — tidak perlu probe.
 */
export function needsAdminProbe(detailData: unknown, me: User | null): boolean {
  if (!me) return false;
  const raw = rawViewerRole(detailData);
  return raw === 'member' || raw === 'collaborator';
}

/**
 * Probe Admin-only: GET settings/features menjawab 200 HANYA untuk
 * Admin efektif repo (`requireRepoRoleOr404` "Admin" — anon dan siapa
 * pun di bawah Admin mendapat 404 BY DESIGN, lihat
 * backend/src/routes/settings.ts; JANGAN "perbaiki" 404 itu).
 * true = viewer BENAR-BENAR Admin di repo ini (peran efektif =
 * max(peran org, peran collaborator)); false = bukan — termasuk bila
 * endpoint 404 atau jaringan gagal (fail-closed: tombol Settings
 * tetap tersembunyi). Tidak mengubah endpoint apa pun; endpoint yang
 * sama sudah dipakai halaman Settings sendiri (RepoSettings.tsx).
 */
export async function probeRepoAdmin(owner: string, repo: string): Promise<boolean> {
  try {
    await api<Record<string, unknown>>(`/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/features`);
    return true;
  } catch {
    return false;
  }
}

/** Peran viewer di sebuah org, dari data apa pun yang tersedia. */
export function orgViewerRole(orgData: unknown, me: User | null): string | null {
  const d = (orgData ?? {}) as { viewer_role?: unknown; org?: { viewer_role?: unknown; members?: { username: string; role?: string }[] }; members?: { username: string; role?: string }[] };
  const fromApi = normalizeRole(d.viewer_role ?? d.org?.viewer_role);
  if (fromApi) return fromApi;
  const members = d.members ?? d.org?.members ?? [];
  if (me && Array.isArray(members)) {
    const mine = members.find((m) => m.username === me.username);
    if (mine) return normalizeRole(mine.role) ?? 'Read';
  }
  return null;
}

export function canWriteRole(role: string | null): boolean {
  return role === 'Admin' || role === 'Maintain' || role === 'Write';
}
export function canAdminRole(role: string | null): boolean {
  return role === 'Admin';
}

const RETURN_TO_KEY = 'sbgit_return_to';

/** Aksi tulis oleh anon (star/fork/komentar/dll.): simpan halaman
 * tujuan lalu arahkan ke login — GitHub melakukan hal yang sama. */
export function goLogin(target?: string) {
  try {
    const hash = target ?? window.location.hash ?? '#/';
    if (hash !== '#/login' && hash !== '#/signup') sessionStorage.setItem(RETURN_TO_KEY, hash);
  } catch { /* storage unavailable */ }
  window.location.hash = '#/login';
}

/** Tujuan kembali setelah login berhasil (hanya hash internal). */
export function takeReturnTo(): string | null {
  try {
    const raw = sessionStorage.getItem(RETURN_TO_KEY);
    sessionStorage.removeItem(RETURN_TO_KEY);
    if (raw && raw.startsWith('#/') && raw !== '#/login' && raw !== '#/signup') return raw;
  } catch { /* storage unavailable */ }
  return null;
}
