#!/usr/bin/env bash
# Uji go/no-go #4 — Apex di murah.co.id (GO / NO-GO sbmedia.my.id).
# Menjawab apakah panel murah.co.id mendukung ALIAS/ANAME/CNAME
# flattening di apex — penentu cara sbmedia.my.id dihidupkan kembali.
#
# Langkah 1 MANUAL di panel murah.co.id (akun FIKRI /
# sakurabeatmedia@gmail.com, login Google) — hanya PEMILIK domain:
#   Kelola DNS sbmedia.my.id -> coba tambah record di apex (@): cari tipe
#   ALIAS / ANAME / CNAME Flattening.
#   - Bila ADA: pasang `@ CNAME/ALIAS -> <target>.up.railway.app`
#     (target dari respons customDomainCreate uji #2) + TXT verifikasi.
#   - Bila TIDAK ADA: JANGAN paksakan record A (Railway tidak
#     mempublikasikan IP statis). Jalur benar: pindahkan nameserver
#     sbmedia.my.id ke Cloudflare (gratis, di panel murah.co.id), lalu
#     pasang CNAME `@` di zona Cloudflare (flattening otomatis).
#     Langkah ini oleh PEMILIK domain dan baru dilakukan setelah
#     keputusan user.
#
# Skrip ini menjalankan langkah 2 (otomatis): cek www (pembanding, CNAME
# biasa — selalu bisa) dan apex, lalu laporkan.
#   APEX_DOMAIN default sbmedia.my.id; EXPECT_TEXT = teks unik gh-pages
#   repo fikri-sbmedia/sbmedia-website (opsional — bila kosong, hanya cek 200).
#
# Exit: 0 = LULUS (apex + www 200), 1 = GAGAL / belum hidup, 3 = TERBLOKIR
# (langkah panel belum dilakukan / target Railway belum ada).
set -u
APEX_DOMAIN="${APEX_DOMAIN:-sbmedia.my.id}"
echo "== DNS saat ini: $APEX_DOMAIN =="
(dig +short "$APEX_DOMAIN" 2>/dev/null || nslookup "$APEX_DOMAIN" 2>/dev/null || echo "(dig/nslookup tidak tersedia — lewati cek DNS)") | head -5
echo "== www.$APEX_DOMAIN (pembanding) =="
(dig +short "www.$APEX_DOMAIN" 2>/dev/null || echo "(dig tidak tersedia)") | head -5
echo
echo "== curl -I https://www.$APEX_DOMAIN/ (harap 200) =="
curl -s -I "https://www.$APEX_DOMAIN/" | head -3
echo "== curl -I https://$APEX_DOMAIN/ (harap 200) =="
curl -s -I "https://$APEX_DOMAIN/" | head -3
fail=0
WWW_CODE=$(curl -s -o /dev/null -w "%{http_code}" "https://www.$APEX_DOMAIN/")
APEX_CODE=$(curl -s -o /dev/null -w "%{http_code}" "https://$APEX_DOMAIN/")
[ "$WWW_CODE" = "200" ] || { echo "www: BELUM 200 (kode $WWW_CODE)"; fail=1; }
[ "$APEX_CODE" = "200" ] || { echo "apex: BELUM 200 (kode $APEX_CODE)"; fail=1; }
if [ -n "${EXPECT_TEXT:-}" ]; then
  curl -s "https://$APEX_DOMAIN/" | grep -q "$EXPECT_TEXT" && echo "apex: isi = gh-pages repo (OK)" || { echo "apex: isi BUKAN gh-pages repo"; fail=1; }
fi
if [ "$fail" -eq 0 ]; then
  echo "UJI #4: LULUS — dokumentasikan cara yang dipakai (flattening murah.co.id vs pindah nameserver ke Cloudflare)."
  exit 0
fi
cat <<'EOF'
UJI #4: BELUM LULUS / TERBLOKIR — bila www hidup tapi apex tidak, masalahnya
spesifik apex (bukan jalur C). Langkah manual yang masih dibutuhkan:
  panel murah.co.id (pemilik domain) — cek ALIAS/ANAME/flattening, atau
  pindahkan nameserver ke Cloudflare setelah keputusan user.
EOF
exit 1
