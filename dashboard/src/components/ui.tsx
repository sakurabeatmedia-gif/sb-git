// Shared UI primitives — GitHub-dark theme (#0d1117 bg, #161b22 panel,
// #58a6ff accent). No emoji icons anywhere.
import type { ReactNode } from 'react';
import { ApiError, goLogin, isGenericRouteNotFound } from '../lib/api';
import { renderMarkdown } from '../lib/md';

export function Button({
  children, onClick, variant = 'default', type = 'button', disabled, className = '', ...rest
}: {
  children: ReactNode; onClick?: () => void; variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'success';
  type?: 'button' | 'submit'; disabled?: boolean; className?: string;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'children' | 'type' | 'disabled' | 'className'>) {
  const base = 'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
  const styles: Record<string, string> = {
    default: 'border-[#30363d] bg-[#21262d] text-[#e6edf3] hover:bg-[#30363d]',
    primary: 'border-[#1f6feb] bg-[#1f6feb] text-white hover:bg-[#388bfd]',
    danger: 'border-[#f85149] bg-[#da3633] text-white hover:bg-[#f85149]',
    ghost: 'border-transparent bg-transparent text-[#e6edf3] hover:bg-[#21262d]',
    success: 'border-[#238636] bg-[#238636] text-white hover:bg-[#2ea043]',
  };
  // Ronde 5: teruskan props ekstra (mis. aria-label) ke <button> —
  // sebelumnya aria-label="Create new" di menu "+" hilang di DOM.
  return (
    <button type={type} disabled={disabled} onClick={onClick} className={`${base} ${styles[variant]} ${className}`} {...rest}>
      {children}
    </button>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-md border border-[#30363d] bg-[#161b22] ${className}`}>{children}</div>;
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`w-full rounded-md border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3] placeholder-[#7d8590] outline-none focus:border-[#58a6ff] focus:ring-1 focus:ring-[#58a6ff] ${props.className ?? ''}`}
    />
  );
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={`w-full rounded-md border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3] placeholder-[#7d8590] outline-none focus:border-[#58a6ff] focus:ring-1 focus:ring-[#58a6ff] ${props.className ?? ''}`}
    />
  );
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={`rounded-md border border-[#30363d] bg-[#21262d] px-2 py-1.5 text-sm text-[#e6edf3] outline-none focus:border-[#58a6ff] ${props.className ?? ''}`}
    />
  );
}

export function Badge({ children, color = '#58a6ff', className = '' }: { children: ReactNode; color?: string; className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${className}`}
      style={{ color, borderColor: `${color}55`, backgroundColor: `${color}14` }}
    >
      {children}
    </span>
  );
}

export function StateBadge({ state }: { state: string }) {
  const s = state.toLowerCase();
  const color = s === 'open' ? '#3fb950' : s === 'closed' ? '#f85149' : s === 'merged' ? '#a371f7' : s === 'draft' ? '#7d8590' : '#58a6ff';
  return <Badge color={color}>{state}</Badge>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <p className="py-8 text-center text-sm text-[#7d8590]">{label}</p>;
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="py-10 text-center">
      <p className="text-sm font-medium text-[#e6edf3]">{title}</p>
      {hint && <p className="mt-1 text-sm text-[#7d8590]">{hint}</p>}
    </div>
  );
}

/** Prompt aksi tulis untuk anon (ronde 4): tombolnya menyimpan halaman
 * tujuan lalu mengarah ke login — GitHub meminta login saat star/fork/
 * komentar, bukan menembok seluruh halaman baca. */
export function SignInPrompt({ action }: { action: string }) {
  return (
    <p className="text-sm text-[#7d8590]">
      <Button onClick={goLogin}>Sign in</Button>{' '}
      <span className="ml-1">to {action}.</span>
    </p>
  );
}

/** Honest unavailable-state box: shown when the backend endpoint is not
 *  implemented yet. Never renders invented numbers. */
export function Unavailable({ feature, detail }: { feature: string; detail?: string }) {
  return (
    <Card className="p-6 text-center">
      <p className="text-sm font-semibold text-[#e6edf3]">{feature} belum tersedia</p>
      <p className="mt-1 text-sm text-[#7d8590]">
        {detail ?? 'Backend belum menyediakan endpoint untuk fitur ini. Halaman ini akan aktif setelah backend menyediakannya — tidak ada data yang ditampilkan di sini.'}
      </p>
    </Card>
  );
}

export function ErrorBox({ err, onRetry }: { err: unknown; onRetry?: () => void }) {
  const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
  const status = err instanceof ApiError ? err.status : undefined;
  // 404 ada dua macam (lihat isGenericRouteNotFound di lib/api.ts):
  // route memang tidak ada -> "Belum tersedia di backend"; resource
  // tidak ada / pemanggil tidak berhak -> "Tidak ditemukan" dengan pesan
  // server apa adanya. 501 tetap "belum tersedia" (endpoint belum ada).
  const routeNotFound = isGenericRouteNotFound(err);
  const resourceNotFound = status === 404 && !routeNotFound;
  const unavailable = status === 501 || routeNotFound;
  return (
    <Card className="p-4">
      <p className="text-sm font-medium text-[#f85149]">
        {unavailable ? 'Belum tersedia di backend' : resourceNotFound ? 'Tidak ditemukan' : 'Gagal memuat data'}
      </p>
      <p className="mt-1 text-sm text-[#7d8590]">{msg}</p>
      {unavailable && (
        <p className="mt-1 text-sm text-[#7d8590]">
          Endpoint ini belum diimplementasikan backend. Halaman menampilkan pesan ini, bukan data karangan.
        </p>
      )}
      {resourceNotFound && (
        <p className="mt-1 text-sm text-[#7d8590]">
          Resource yang diminta tidak ada, atau Anda tidak memiliki akses ke sana.
        </p>
      )}
      {onRetry && <Button className="mt-3" onClick={onRetry}>Coba lagi</Button>}
    </Card>
  );
}

export function PageTitle({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-[#e6edf3]">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-[#7d8590]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Tabs({ items, active }: { items: { label: string; href: string; count?: number }[]; active: string }) {
  return (
    <nav className="mb-4 flex gap-1 overflow-x-auto border-b border-[#30363d]">
      {items.map((t) => (
        <a
          key={t.label}
          href={t.href}
          className={`whitespace-nowrap px-3 py-2 text-sm ${
            active === t.label
              ? 'border-b-2 border-[#f778ba] font-semibold text-[#e6edf3]'
              : 'text-[#7d8590] hover:text-[#e6edf3]'
          }`}
        >
          {t.label}
          {t.count !== undefined && (
            <span className="ml-1.5 rounded-full bg-[#30363d] px-1.5 py-0.5 text-xs">{t.count}</span>
          )}
        </a>
      ))}
    </nav>
  );
}

export function timeAgo(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const s = Math.floor((Date.now() - d.getTime()) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  if (days < 30) return `${days}d ago`;
  return d.toLocaleDateString();
}

export function Markdown({ source, className = '' }: { source: string; className?: string }) {
  return (
    <div
      className={`markdown-body text-sm leading-relaxed text-[#e6edf3] [&_.md-h1]:text-xl [&_.md-h1]:font-semibold [&_.md-h1]:mt-4 [&_.md-h1]:mb-2 [&_.md-h2]:text-lg [&_.md-h2]:font-semibold [&_.md-h2]:mt-4 [&_.md-h2]:mb-2 [&_.md-h3]:font-semibold [&_.md-h3]:mt-3 [&_.md-h3]:mb-1 [&_.md-p]:my-2 [&_.md-ul]:list-disc [&_.md-ul]:pl-5 [&_.md-ul]:my-2 [&_.md-ol]:list-decimal [&_.md-ol]:pl-5 [&_.md-ol]:my-2 [&_.md-li]:my-0.5 [&_.md-pre]:overflow-x-auto [&_.md-pre]:rounded-md [&_.md-pre]:bg-[#0d1117] [&_.md-pre]:border [&_.md-pre]:border-[#30363d] [&_.md-pre]:p-3 [&_.md-pre]:my-2 [&_.md-pre]:text-xs [&_.md-code]:rounded [&_.md-code]:bg-[#30363d] [&_.md-code]:px-1 [&_.md-code]:py-0.5 [&_.md-code]:text-xs [&_.md-bq]:border-l-4 [&_.md-bq]:border-[#30363d] [&_.md-bq]:pl-3 [&_.md-bq]:text-[#7d8590] [&_.md-hr]:border-[#30363d] [&_.md-hr]:my-3 ${className}`}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }}
    />
  );
}
