import { useEffect, useState } from 'react';
import { api, getStoredUser, goLogin } from '../lib/api';

/**
 * Reactions emoji ala GitHub (Tim SB Git Lanjutan, ronde 6, P1-A / I-1).
 *
 * Satu baris tombol untuk satu subjek (issue / PR / komentar): tiap
 * emoji menampilkan hitungannya; emoji yang sudah diberi si pemanggil
 * ditandai. Klik = toggle (klik kedua menghapus reaksi, seperti GitHub).
 * Tanpa login, hitungan tetap terlihat tapi klik mengarah ke login.
 */

export const REACTION_EMOJI: { content: string; emoji: string; label: string }[] = [
  { content: '+1', emoji: '👍', label: '+1' },
  { content: '-1', emoji: '👎', label: '-1' },
  { content: 'laugh', emoji: '😄', label: 'laugh' },
  { content: 'hooray', emoji: '🎉', label: 'hooray' },
  { content: 'confused', emoji: '😕', label: 'confused' },
  { content: 'heart', emoji: '❤️', label: 'heart' },
  { content: 'rocket', emoji: '🚀', label: 'rocket' },
  { content: 'eyes', emoji: '👀', label: 'eyes' },
];

interface ReactionSummary {
  subject_type: string;
  subject_id: string;
  counts: Record<string, number>;
  total: number;
  mine: string[];
}

export function Reactions({ owner, repo, subjectType, subjectId }: {
  owner: string; repo: string; subjectType: string; subjectId?: string | null;
}) {
  const me = getStoredUser();
  const [summary, setSummary] = useState<ReactionSummary | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!subjectId) { setSummary(null); return; }
    let alive = true;
    api<{ reactions?: ReactionSummary[] }>(
      `/api/v1/repos/${owner}/${repo}/reactions?subject_type=${encodeURIComponent(subjectType)}&subject_id=${encodeURIComponent(subjectId)}`,
    ).then((d) => { if (alive) setSummary(d.reactions?.[0] ?? null); })
      .catch(() => { if (alive) setSummary(null); });
    return () => { alive = false; };
  }, [owner, repo, subjectType, subjectId]);

  if (!subjectId) return null;

  async function toggle(content: string) {
    if (!me) { goLogin(window.location.hash || '#/'); return; }
    if (busy) return;
    setBusy(true);
    try {
      const r = await api<{ reacted?: boolean; reaction?: ReactionSummary }>(
        `/api/v1/repos/${owner}/${repo}/reactions`,
        { body: { subject_type: subjectType, subject_id: subjectId, content } },
      );
      if (r.reaction) setSummary(r.reaction);
    } catch {
      /* biarkan tampilan lama — error sudah tertangani halaman induk */
    } finally { setBusy(false); }
  }

  const counts = summary?.counts ?? {};
  const mine = new Set(summary?.mine ?? []);
  const total = summary?.total ?? 0;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1" aria-label="Reactions">
      {REACTION_EMOJI.map(({ content, emoji, label }) => {
        const n = counts[content] ?? 0;
        const active = mine.has(content);
        return (
          <button
            key={content}
            type="button"
            title={active ? `Remove your ${label} reaction` : `React with ${label}`}
            aria-pressed={active}
            disabled={busy}
            onClick={() => toggle(content)}
            className={`rounded-full border px-2 py-0.5 text-xs ${active ? 'border-[#f778ba] bg-[#f778ba33] text-[#f778ba]' : 'border-[#30363d] bg-[#0d1117] text-[#7d8590] hover:border-[#7d8590] hover:text-[#e6edf3]'}`}
          >
            <span aria-hidden>{emoji}</span>{n > 0 && <span className="ml-1">{n}</span>}
          </button>
        );
      })}
      {total === 0 && <span className="text-xs text-[#7d8590]">No reactions yet — be the first.</span>}
    </div>
  );
}
