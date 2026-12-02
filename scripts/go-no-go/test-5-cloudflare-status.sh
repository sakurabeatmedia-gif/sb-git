#!/usr/bin/env bash
# Uji go/no-go #5 — Status Cloudflare dua lapis (GO / NO-GO POLLING).
# Membuktikan `status` dan `ssl.status` keduanya mencapai `active`, dan
# mengukur waktu dari CNAME terpasang sampai aktif. Memakai domain yang
# sama dengan uji #1 (bila #1 sudah jalan) atau domain uji kedua.
#
# Env yang dibutuhkan:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID, CF_HOSTNAME_ID,
#   TEST_DOMAIN, (opsional EXPECT_TEXT, POLL_MINUTES default 60)
#
# Mencatat: T0 = waktu mulai polling; T1 = status -> active;
# T2 = ssl.status -> active. Perhatikan: ada jeda nyata antara T1 dan T2
# — situs BELUM boleh dinyatakan aktif di T1.
# Uji negatif (hapus CNAME, poll lagi, pasang kembali) TIDAK dilakukan
# otomatis oleh skrip ini — itu langkah manual setelah uji utama lolos.
#
# Exit: 0 = LULUS, 1 = GAGAL (ssl tidak pernah active dalam batas waktu),
#       3 = TERBLOKIR (token/ID belum ada).
set -u
POLL_MINUTES="${POLL_MINUTES:-60}"
missing=0
for v in CLOUDFLARE_API_TOKEN CLOUDFLARE_ZONE_ID CF_HOSTNAME_ID TEST_DOMAIN; do
  [ -n "${!v:-}" ] || { echo "BLOKIR: env $v belum diset"; missing=1; }
done
if [ "$missing" -ne 0 ]; then
  cat <<'EOF'
TERBLOKIR — uji #5 butuh:
  1. API token Cloudflare + Zone ID zona sbmedia.my.id (dibuat pemilik
     akun di dash.cloudflare.com; JANGAN pakai Global API Key).
  2. Custom hostname sudah terdaftar (CF_HOSTNAME_ID dari uji #1, atau
     daftarkan baru via POST /zones/{zone_id}/custom_hostnames).
  3. CNAME TEST_DOMAIN -> customers.sbmedia.my.id + TXT _cf-custom-hostname
     (pre-validasi) + TXT/CNAME _acme-challenge bila ada, terpasang di DNS.
EOF
  exit 3
fi
T0=$(date -u +%s)
echo "T0=$(date -u -d "@$T0" +%FT%TZ) — mulai polling $TEST_DOMAIN tiap 2 menit (maks ${POLL_MINUTES} m)"
T1=""; T2=""
i=0
while [ $i -lt "$POLL_MINUTES" ]; do
  RESP=$(curl -s "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/custom_hostnames/$CF_HOSTNAME_ID" \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN")
  ST=$(echo "$RESP" | python3 -c "import json,sys; d=json.load(sys.stdin).get('result') or {}; print(d.get('status','?'))" 2>/dev/null)
  SSL=$(echo "$RESP" | python3 -c "import json,sys; d=json.load(sys.stdin).get('result') or {}; print((d.get('ssl') or {}).get('status','?'))" 2>/dev/null)
  ERR=$(echo "$RESP" | python3 -c "import json,sys; d=json.load(sys.stdin).get('result') or {}; print('; '.join(d.get('errors') or []))" 2>/dev/null)
  now=$(date -u +%s)
  echo "t+$(( (now - T0) / 60 ))m: status=$ST ssl.status=$SSL ${ERR:+errors: $ERR}"
  [ -z "$T1" ] && [ "$ST" = "active" ] && T1=$((now - T0)) && echo "  -> T1 (status active): ${T1}s setelah T0"
  if [ "$ST" = "active" ] && [ "$SSL" = "active" ]; then
    T2=$((now - T0))
    echo "  -> T2 (ssl active): ${T2}s setelah T0 (T1->T2: $((T2 - ${T1:-0}))s)"
    echo "== curl https://$TEST_DOMAIN/ (harap 200) =="
    curl -s -I "https://$TEST_DOMAIN/" | head -3
    if [ -n "${EXPECT_TEXT:-}" ]; then
      curl -s "https://$TEST_DOMAIN/" | grep -q "$EXPECT_TEXT" && echo "isi repo benar." || { echo "UJI #5: GAGAL — isi bukan repo uji"; exit 1; }
    fi
    echo "UJI #5: LULUS — T0->T1: ${T1}s, T1->T2: $((T2 - T1))s."
    echo "Langkah manual lanjutan (uji negatif): hapus CNAME, poll lagi (status harus memburuk), pasang kembali."
    exit 0
  fi
  sleep 120; i=$((i + 2))
done
echo "UJI #5: GAGAL — ssl.status tidak pernah active dalam ${POLL_MINUTES} menit."
echo "Bila error persisten 'does not CNAME to this zone' padahal CNAME sudah benar: indikasi masalah fallback origin / Worker."
exit 1
