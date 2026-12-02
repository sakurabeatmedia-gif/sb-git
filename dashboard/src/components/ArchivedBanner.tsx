/**
 * R-8 (parity/repo): banner "repository has been archived" ala GitHub.
 *
 * TITIK PASANG (untuk koordinator — RepoCode.tsx milik tim lain, jangan
 * edit langsung dari tim ini): render komponen ini di RepoCode.tsx,
 * tepat di bawah header repo (nama + tombol Watch/Star/Fork) dan di
 * atas tabel file, hanya bila `repo.archived === true`:
 *
 *   {repo.archived && <ArchivedBanner owner={owner} repo={repo.name} isAdmin={repo.viewer_role === 'owner' || repo.viewer_role === 'Admin'} />}
 *
 * `isAdmin` menampilkan tautan ke Settings → Danger zone untuk
 * mengarsipkan kembali; pembaca biasa hanya melihat banner.
 */
export default function ArchivedBanner({ owner, repo, isAdmin }: { owner: string; repo: string; isAdmin?: boolean }) {
  return (
    <div className="mb-4 rounded-md border border-[#d29922] bg-[#d29922]/10 px-4 py-3 text-sm">
      <p className="font-semibold text-[#e3b341]">This repository has been archived.</p>
      <p className="mt-1 text-[#e6edf3]">
        It is now read-only. You can still view files, clone it, and fork it, but you cannot push,
        open pull requests or issues, or make any other changes.
        {isAdmin ? (
          <>
            {' '}To resume work, unarchive it in{' '}
            <a href={`#/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/danger`}>Settings → Danger zone</a>.
          </>
        ) : (
          <> Contact the repository owner if you need changes.</>
        )}
      </p>
    </div>
  );
}
