-- SB Git — 006_custom_domains.sql
-- Tabel domain custom untuk Pages (riset: sb-git-domain-custom-research.md §7.1).
-- Satu repo boleh punya banyak hostname; satu hostname hanya boleh milik
-- satu repo (UNIQUE hostname). Status mengikuti enum UI §7.2 riset.
-- Idempotent: aman dijalankan ulang (gaya migrasi 001_init.sql).
-- Diterapkan dari draf ~/workspace/sb-git-domains-draft/005_custom_domains.sql
-- (verbatim, tanpa perubahan) ke clone HEAD 5541988. Catatan: di HEAD ini
-- belum ada migrasi 004 (direktori migrations/ hanya berisi 001–003);
-- bila worker lain menambahkan 004, file ini tetap terurut sesudahnya.

CREATE TABLE IF NOT EXISTS custom_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Repo yang dilayani hostname ini.
  repo_id UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  -- Pemilik repo pada saat domain didaftarkan (denormalisasi untuk audit;
  -- kebenaran kepemilikan repo tetap dicek lewat repos.owner_id).
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Hostname ASCII lowercase (punycode untuk IDN). Selalu simpan hasil
  -- normalisasi domainToASCII + toLowerCase, jangan input mentah user.
  hostname TEXT NOT NULL UNIQUE,
  -- pages_subdomain = <owner>-<repo>.pages.sbmedia.my.id (jalur A, otomatis)
  -- custom          = domain milik user (jalur B Cloudflare / jalur C Railway)
  kind TEXT NOT NULL DEFAULT 'custom'
    CHECK (kind IN ('pages_subdomain', 'custom')),
  -- Provider yang menerbitkan sertifikat + merutekan hostname ini.
  provider TEXT NOT NULL
    CHECK (provider IN ('railway', 'cloudflare')),
  -- ID di sisi provider: Railway custom domain id, atau Cloudflare
  -- custom hostname id. NULL sampai pendaftaran provider berhasil.
  provider_id TEXT,
  -- Enum UI (riset §7.2): belum_terverifikasi | menunggu_sertifikat |
  -- aktif | gagal | pending_hapus
  status TEXT NOT NULL DEFAULT 'belum_terverifikasi'
    CHECK (status IN ('belum_terverifikasi', 'menunggu_sertifikat', 'aktif', 'gagal', 'pending_hapus')),
  -- Respons mentah terakhir dari provider (status.dnsRecords,
  -- certificateStatus, ssl.status, errors[], ...). Jangan dipangkas:
  -- pesan error provider ditampilkan apa adanya ke user (riset §7.2).
  status_detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Instruksi DNS untuk user: array {type, name, value, purpose}
  -- (CNAME routing + TXT verifikasi + TXT/CNAME _acme-challenge bila ada).
  dns_records JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Token verifikasi kepemilikan dari provider (TXT _railway-verify /
  -- _cf-custom-hostname). Disimpan terpisah dari dns_records supaya
  -- mudah dibaca worker saat membangun instruksi.
  verification_token TEXT,
  -- Pesan error terakhir yang ramah dibaca (salinan ringkas dari
  -- status_detail; kolom ini yang ditampilkan di UI bila status=gagal).
  error_message TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Terakhir kali worker domain-sync memeriksa domain ini ke provider.
  last_checked_at TIMESTAMPTZ,
  -- Jadwal pemeriksaan berikutnya (backoff 1 -> 5 -> 15 menit, riset §7.1).
  -- NULL = ikut jadwal default worker (tiap 5 menit).
  next_check_at TIMESTAMPTZ,
  -- Jumlah pemeriksaan gagal berturut-turut (untuk backoff + alarm).
  check_failures INT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_custom_domains_repo ON custom_domains (repo_id);
CREATE INDEX IF NOT EXISTS idx_custom_domains_hostname_lower ON custom_domains (LOWER(hostname));
CREATE INDEX IF NOT EXISTS idx_custom_domains_status ON custom_domains (status);
-- Worker domain-sync hanya memindai domain yang belum final dan sudah
-- waktunya diperiksa; index ini yang membuat scan itu murah.
CREATE INDEX IF NOT EXISTS idx_custom_domains_sync_due ON custom_domains (next_check_at)
  WHERE status IN ('belum_terverifikasi', 'menunggu_sertifikat', 'pending_hapus');
-- Satu repo tidak boleh mendaftarkan hostname yang sama dua kali
-- (UNIQUE hostname global sudah menjamin ini; index ini untuk listing).
CREATE INDEX IF NOT EXISTS idx_custom_domains_repo_hostname ON custom_domains (repo_id, hostname);

COMMENT ON TABLE custom_domains IS 'Domain custom Pages. Satu hostname = satu repo. Lihat sb-git-domains-draft/host-routing.md dan domain-sync.md.';
