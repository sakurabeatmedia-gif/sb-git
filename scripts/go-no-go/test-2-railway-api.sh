#!/usr/bin/env bash
# Uji go/no-go #2 — API Railway customDomainCreate (GO / NO-GO JALUR C).
# Membuktikan pendaftaran domain lewat API (bukan dashboard) bekerja, dan
# menjawab: apakah respons create langsung berisi status.dnsRecords +
# verificationToken, atau butuh query lanjutan customDomain(id)?
#
# Env yang dibutuhkan:
#   RAILWAY_API_TOKEN, RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT_ID,
#   RAILWAY_SERVICE_ID, TEST_DOMAIN (default uji-railway.sbmedia.my.id)
# Mode:
#   ./test-2-railway-api.sh            -> available + create + simpan JSON + 1x status
#   ./test-2-railway-api.sh --poll     -> di atas + polling sampai ISSUED (POLL_MINUTES, default 60)
#   ./test-2-railway-api.sh --cleanup  -> hapus domain uji (baca id dari file hasil create)
# File hasil: ./out-test-2-create.json (respons mentah — JANGAN hapus sebelum --cleanup).
#
# Exit: 0 = LULUS (atau langkah create selesai + instruksi DNS didapat),
#       1 = GAGAL, 3 = TERBLOKIR (token/ID belum ada).
set -u
GQL="https://backboard.railway.com/graphql/v2"
OUT="./out-test-2-create.json"
TEST_DOMAIN="${TEST_DOMAIN:-uji-railway.sbmedia.my.id}"
POLL_MINUTES="${POLL_MINUTES:-60}"

missing=0
for v in RAILWAY_API_TOKEN RAILWAY_PROJECT_ID RAILWAY_ENVIRONMENT_ID RAILWAY_SERVICE_ID; do
  [ -n "${!v:-}" ] || { echo "BLOKIR: env $v belum diset"; missing=1; }
done
if [ "$missing" -ne 0 ]; then
  cat <<'EOF'
TERBLOKIR — uji #2 butuh:
  1. Workspace token Railway (railway.com/account/tokens; hanya tampil
     sekali; simpan sebagai secret server-side RAILWAY_API_TOKEN).
  2. Project ID, Environment ID, Service ID service Pages Railway
     (project gleaming-reprieve, akun sakurabeatmedia@gmail.com).
  3. Domain uji yang DNS-nya bisa dikontrol (TEST_DOMAIN).
  Token dibuat pemilik akun lewat dashboard; JANGAN minta password akun.
EOF
  exit 3
fi

gql() { # $1 = query JSON (sudah jadi string JSON lengkap)
  curl -s "$GQL" -H "Authorization: Bearer $RAILWAY_API_TOKEN" -H "Content-Type: application/json" -d "$1"
}

if [ "${1:-}" = "--cleanup" ]; then
  [ -f "$OUT" ] || { echo "GAGAL: $OUT tidak ada — tidak tahu id domain uji"; exit 1; }
  ID=$(python3 -c "import json;print(json.load(open('$OUT'))['data']['customDomainCreate']['id'])" 2>/dev/null || echo "")
  [ -n "$ID" ] || { echo "GAGAL: tidak bisa baca id dari $OUT"; exit 1; }
  echo "Menghapus domain uji id=$ID ..."
  gql "{\"query\":\"mutation(\$id:String!,\$p:String!){customDomainDelete(id:\$id,projectId:\$p)}\",\"variables\":{\"id\":\"$ID\",\"p\":\"$RAILWAY_PROJECT_ID\"}}"
  echo; echo "Cleanup selesai — cek slot Railway kembali bebas."
  exit 0
fi

echo "== 1) customDomainAvailable($TEST_DOMAIN) =="
gql "{\"query\":\"query(\$d:String!){customDomainAvailable(domain:\$d){available message}}\",\"variables\":{\"d\":\"$TEST_DOMAIN\"}}"
echo

echo "== 2) customDomainCreate — SIMPAN respons mentah ke $OUT =="
gql "{\"query\":\"mutation(\$i:CustomDomainCreateInput!){customDomainCreate(input:\$i){id domain verificationToken status{verified certificateStatus dnsRecords{name type value status message} cnameCheck}}}\",\"variables\":{\"input\":{\"projectId\":\"$RAILWAY_PROJECT_ID\",\"environmentId\":\"$RAILWAY_ENVIRONMENT_ID\",\"serviceId\":\"$RAILWAY_SERVICE_ID\",\"domain\":\"$TEST_DOMAIN\"}}}" | tee "$OUT"
echo
ID=$(python3 -c "import json;print(json.load(open('$OUT'))['data']['customDomainCreate']['id'])" 2>/dev/null || echo "")
[ -n "$ID" ] || { echo "GAGAL: create tidak mengembalikan id (lihat $OUT)"; exit 1; }
HAS_DNS=$(python3 -c "import json;d=json.load(open('$OUT'))['data']['customDomainCreate'].get('status') or {};print(len(d.get('dnsRecords') or []))" 2>/dev/null || echo 0)
if [ "$HAS_DNS" -gt 0 ]; then
  echo "FAKTA: respons create LANGSUNG berisi dnsRecords ($HAS_DNS record) — dokumen resmi benar."
else
  echo "FAKTA: respons create TIDAK berisi dnsRecords — butuh query lanjutan (laporan forum 2024 benar)."
  echo "== 3) query lanjutan customDomain(id) =="
  gql "{\"query\":\"query(\$id:String!,\$p:String!){customDomain(id:\$id,projectId:\$p){id domain verificationToken status{verified certificateStatus dnsRecords{name type value status message}}}}\",\"variables\":{\"id\":\"$ID\",\"p\":\"$RAILWAY_PROJECT_ID\"}}"
  echo
fi

echo "Pasang record DNS dari atas di DNS $TEST_DOMAIN, lalu polling:"
echo "  TEST_DOMAIN=$TEST_DOMAIN $0 --poll   (maks ${POLL_MINUTES} menit, tiap 5 menit)"
if [ "${1:-}" = "--poll" ]; then
  echo "== polling customDomain(id) sampai certificateStatus=ISSUED =="
  i=0
  while [ $i -lt "$POLL_MINUTES" ]; do
    ST=$(gql "{\"query\":\"query(\$id:String!,\$p:String!){customDomain(id:\$id,projectId:\$p){status{verified certificateStatus dnsRecords{name type value status}}}}\",\"variables\":{\"id\":\"$ID\",\"p\":\"$RAILWAY_PROJECT_ID\"}}")
    echo "t+${i}m: $ST"
    echo "$ST" | grep -q '"certificateStatus":"ISSUED"' && {
      echo "Sertifikat ISSUED."
      echo "== curl https://$TEST_DOMAIN/ (harap 200) =="
      curl -s -I "https://$TEST_DOMAIN/" | head -3
      echo "UJI #2: LULUS — jangan lupa hapus domain uji: $0 --cleanup"
      exit 0
    }
    echo "$ST" | grep -q '"certificateStatus":"FAILED"' && { echo "UJI #2: GAGAL — sertifikat FAILED"; exit 1; }
    sleep 300; i=$((i + 5))
  done
  echo "UJI #2: BELUM LULUS — sertifikat belum ISSUED dalam ${POLL_MINUTES} menit (Railway mencoba sampai 72 jam). Jalankan --poll lagi nanti."
  exit 1
fi
echo "UJI #2 (tahap create): SELESAI — instruksi DNS di atas; lanjut --poll setelah DNS dipasang."
exit 0
