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
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'blob' | 'tree' | string;
  size?: number;
  mode?: string;
}

export interface Commit {
  sha: string;
  message: string;
  author?: string;
  author_name?: string;
  author_email?: string;
  committer?: string;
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
  number?: number;
  status?: string;
  column?: string;
  body?: string;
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
  description?: string;
  members_count?: number;
  repos_count?: number;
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
