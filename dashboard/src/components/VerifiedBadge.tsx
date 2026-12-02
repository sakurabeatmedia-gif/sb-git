import { Badge } from './ui';

export type VerificationStatus = 'verified' | 'unverified' | 'unsigned';

export interface VerificationInfo {
  status: VerificationStatus;
  fingerprint?: string | null;
  signer?: string | null;
}

/**
 * Badge verifikasi tanda tangan commit ala GitHub (Tim SB Git Parity, T-8).
 *
 *   - "verified"   — tanda tangan GPG valid dari kunci yang terdaftar
 *                    pada pemilik commit  -> badge hijau "✓ Verified"
 *   - "unverified" — ada tanda tangan tapi tidak cocok / tidak dikenal /
 *                    rusak               -> badge kuning "Unverified"
 *   - "unsigned"   — commit tidak bertanda tangan -> tanpa badge sama sekali
 *
 * Status dihitung server (GET /api/v1/repos/:owner/:repo/git/commits/
 * :sha/verification); komponen ini hanya tampilan.
 */
export function VerifiedBadge({ status, fingerprint, signer }: VerificationInfo) {
  if (status === 'unsigned') return null;
  if (status === 'verified') {
    const title = signer
      ? `Signed and verified${fingerprint ? ` — key ${fingerprint}` : ''} (${signer})`
      : 'Signed and verified';
    return (
      <span title={title}>
        <Badge color="#3fb950">✓ Verified</Badge>
      </span>
    );
  }
  const title = signer
    ? `Signature present but could not be verified (${signer})`
    : 'Signature present but could not be verified';
  return (
    <span title={title}>
      <Badge color="#d29922">Unverified</Badge>
    </span>
  );
}
