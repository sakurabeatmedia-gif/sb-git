#!/usr/bin/env bash
# Verifikasi end-to-end Fase 0 domain (GAP-1/GAP-7/GAP-8/GAP-9/GAP-10) — LOKAL SAJA.
# Backend sungguhan (tsx src/index.ts) + Postgres uji sbgit_fase0 + repo
# fixture nyata (gh-pages + /docs). TIDAK menyentuh live/Railway/DNS.
# Jalankan dari mana saja:  bash scripts/go-no-go/test-fase0-pages-settings.sh
# Prasyarat: Postgres lokal jalan; DB sbgit_fase0 sudah dibuat.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"  # root repo (skrip di scripts/go-no-go/)
BASE="http://127.0.0.1:3101"
REPOS_DIR="/tmp/sbgit-fase0-repos"
rm -rf "$REPOS_DIR"
sudo -u postgres psql -c "DROP DATABASE IF EXISTS sbgit_fase0;" -c "CREATE DATABASE sbgit_fase0 OWNER sbgit_test;" >/dev/null
SECRET="$(openssl rand -hex 32)"
EDGE="$(openssl rand -hex 32)"
pass=0; fail=0
ok()   { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (harap: $3, dapat: $2)"; fail=$((fail+1)); fi; }
has()  { if echo "$2" | grep -qF "$3"; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (tidak ada '$3' di: $(echo "$2" | head -c 300))"; fail=$((fail+1)); fi; }
not()  { if echo "$2" | grep -qF "$3"; then echo "FAIL  $1 (tidak boleh ada '$3')"; fail=$((fail+1)); else echo "PASS  $1"; pass=$((pass+1)); fi; }

cd "$ROOT/backend" || exit 1
PORT=3101 DATABASE_URL="postgres://sbgit_test:fase0-test@127.0.0.1:5432/sbgit_fase0" \
  REPOS_DIR="$REPOS_DIR" ADMIN_JWT_SECRET="$SECRET" SBGIT_EDGE_SECRET="$EDGE" \
  PUBLIC_URL="" nohup ./node_modules/.bin/tsx src/index.ts > /tmp/fase0-backend.log 2>&1 &
BEPID=$!
trap 'kill $BEPID 2>/dev/null' EXIT
for i in $(seq 1 40); do curl -s "$BASE/health" >/dev/null 2>&1 && break; sleep 1; done

echo "== /health (GAP-7 + GAP-13) =="
H="$(curl -s "$BASE/health")"
echo "$H" | jq . 2>/dev/null || echo "$H"
has "health: service sbgit" "$H" '"service":"sbgit"'
has "health: db true" "$H" '"db":true'
has "health: domain_sync.configured=false (tanpa token)" "$H" '"configured":false'
has "health: domain_sync.enabled=false" "$H" '"enabled":false'
has "health: commit field ada (null lokal)" "$H" '"commit"'

echo "== signup + repo fixture =="
SIGN="$(curl -s -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' -d '{"username":"fase0","email":"fase0@example.com","password":"fase0-password-123"}')"
TOKEN="$(echo "$SIGN" | jq -r '.token // empty')"
if [ -n "$TOKEN" ] && [ "$TOKEN" != "null" ]; then echo "PASS  signup 200 + token"; pass=$((pass+1)); else echo "FAIL  signup: $SIGN"; fail=$((fail+1)); exit 1; fi
REPO="$(curl -s -X POST "$BASE/api/v1/repos" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"name":"site","visibility":"public"}')"
REPO_ID="$(echo "$REPO" | jq -r .repo.id)"
echo "repo id: $REPO_ID"
BARE="$REPOS_DIR/fase0/site.git"
ls -d "$BARE" >/dev/null 2>&1 && echo "PASS  bare repo dibuat" && pass=$((pass+1)) || { echo "FAIL  bare repo tidak ada: $REPO"; fail=$((fail+1)); }

# Publish konten: main -> /docs (DOCS-MARKER), gh-pages -> root (GH-MARKER).
W="$(mktemp -d)"
git clone -q "$BARE" "$W/w" 2>/dev/null
git -C "$W/w" config user.name fase0; git -C "$W/w" config user.email fase0@example.com
git -C "$W/w" checkout -q --orphan main
mkdir -p "$W/w/docs"; echo '<h1>FASE0-DOCS-MARKER</h1>' > "$W/w/docs/index.html"
git -C "$W/w" add .; git -C "$W/w" commit -qm "docs"; git -C "$W/w" push -q origin main
git -C "$W/w" checkout -q --orphan gh-pages
git -C "$W/w" rm -rfq . 2>/dev/null; echo '<h1>FASE0-GH-MARKER</h1>' > "$W/w/index.html"
git -C "$W/w" add .; git -C "$W/w" commit -qm "pages"; git -C "$W/w" push -q origin gh-pages
rm -rf "$W"

echo "== GET /settings/pages (GAP-1) =="
ANON="$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/v1/repos/fase0/site/settings/pages")"
ok "anon -> 404 (Admin-only oracle)" "$ANON" "404"
P="$(curl -s "$BASE/api/v1/repos/fase0/site/settings/pages" -H "Authorization: Bearer $TOKEN")"
echo "$P" | jq . 2>/dev/null
has "pages: enabled=true default" "$P" '"enabled":true'
has "pages: source=gh-pages default" "$P" '"source":"gh-pages"'
has "pages: custom_domains=[] default" "$P" '"custom_domains":[]'

echo "== servePagesRepo: perilaku lama bila belum dikonfigurasi =="
PG="$(curl -s "$BASE/pages/fase0/site/")"
has "path /pages sajikan gh-pages (fallback lama)" "$PG" "FASE0-GH-MARKER"

echo "== POST /settings/pages source=docs =="
S1="$(curl -s -X POST "$BASE/api/v1/repos/fase0/site/settings/pages" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"source":"docs"}')"
has "POST docs tersimpan" "$S1" '"source":"docs"'
PG2="$(curl -s "$BASE/pages/fase0/site/")"
has "source=docs sajikan /docs" "$PG2" "FASE0-DOCS-MARKER"
not "source=docs tidak sajikan gh-pages" "$PG2" "FASE0-GH-MARKER"

echo "== POST /settings/pages enabled=false =="
S2="$(curl -s -X POST "$BASE/api/v1/repos/fase0/site/settings/pages" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"enabled":false,"source":"gh-pages"}')"
has "POST enabled=false tersimpan" "$S2" '"enabled":false'
PG3_CODE="$(curl -s -o /dev/null -w "%{http_code}" "$BASE/pages/fase0/site/")"
ok "enabled=false -> Pages 404" "$PG3_CODE" "404"
PG3="$(curl -s "$BASE/pages/fase0/site/")"
has "enabled=false -> pesan Pages is disabled" "$PG3" "Pages is disabled"

echo "== POST domain ke repo Pages mati -> 409 (GAP-1 lanjutan) =="
D1_CODE="$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/v1/repos/fase0/site/settings/domains" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"domain":"uji-domain.example.com"}')"
ok "POST domain saat Pages mati -> 409" "$D1_CODE" "409"

echo "== POST /settings/pages enabled=true (pulihkan) =="
curl -s -X POST "$BASE/api/v1/repos/fase0/site/settings/pages" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null
PG4="$(curl -s "$BASE/pages/fase0/site/")"
has "enabled=true lagi -> sajikan gh-pages" "$PG4" "FASE0-GH-MARKER"

echo "== POST /settings/pages validasi =="
V1="$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/v1/repos/fase0/site/settings/pages" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"source":"bogus"}')"
ok "source bogus -> 400" "$V1" "400"

echo "== GET /settings/domains: limit source (GAP-8) =="
DL="$(curl -s "$BASE/api/v1/repos/fase0/site/settings/domains" -H "Authorization: Bearer $TOKEN")"
has "domains: railway_domain_limit_source=default" "$DL" '"railway_domain_limit_source":"default"'
has "domains: railway_domain_limit=20" "$DL" '"railway_domain_limit":20'

echo "== GAP-10: batas per repo (5) + rate limit =="
# Sisip 5 baris domain langsung ke DB (provider tidak dipanggil untuk cek ini).
sudo -u postgres psql -d sbgit_fase0 -c "INSERT INTO custom_domains (repo_id, owner_id, hostname, kind, provider, status, created_by) SELECT '$REPO_ID', (SELECT id FROM users WHERE username='fase0'), 'd'||g||'.example.com', 'custom', 'cloudflare', 'belum_terverifikasi', (SELECT id FROM users WHERE username='fase0') FROM generate_series(1,5) g;" >/dev/null
D2="$(curl -s -X POST "$BASE/api/v1/repos/fase0/site/settings/domains" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"domain":"baru.example.com"}')"
has "repo sudah 5 domain -> 409 batas per repo" "$D2" "Batas domain custom per repo tercapai"
sudo -u postgres psql -d sbgit_fase0 -c "DELETE FROM custom_domains WHERE repo_id='$REPO_ID';" >/dev/null
# Rate limit: 10 baris 1 jam terakhir -> 429 (limit per repo 5 tidak kena karena status gagal tidak dihitung).
sudo -u postgres psql -d sbgit_fase0 -c "INSERT INTO custom_domains (repo_id, owner_id, hostname, kind, provider, status, created_by) SELECT '$REPO_ID', (SELECT id FROM users WHERE username='fase0'), 'r'||g||'.example.com', 'custom', 'cloudflare', 'gagal', (SELECT id FROM users WHERE username='fase0') FROM generate_series(1,10) g;" >/dev/null
D3_CODE="$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/v1/repos/fase0/site/settings/domains" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"domain":"baru2.example.com"}')"
ok "10 pendaftaran/jam -> 429" "$D3_CODE" "429"
sudo -u postgres psql -d sbgit_fase0 -c "DELETE FROM custom_domains WHERE repo_id='$REPO_ID';" >/dev/null

echo "== GET /admin/domain-sync/status (GAP-7) =="
A1_CODE="$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/v1/admin/domain-sync/status" -H "Authorization: Bearer $TOKEN")"
ok "non-admin -> 403" "$A1_CODE" "403"
sudo -u postgres psql -d sbgit_fase0 -c "UPDATE users SET is_admin=true WHERE username='fase0';" >/dev/null
A2="$(curl -s "$BASE/api/v1/admin/domain-sync/status" -H "Authorization: Bearer $TOKEN")"
echo "$A2" | jq . 2>/dev/null
has "admin: configured=false" "$A2" '"configured":false'
has "admin: pending=0" "$A2" '"pending":0'
has "admin: limit_source=default" "$A2" '"railway_domain_limit_source":"default"'

echo "== log startup: peringatan GAP-8 =="
sleep 1
grep -q "RAILWAY_DOMAIN_LIMIT not set" /tmp/fase0-backend.log && { echo "PASS  log: peringatan RAILWAY_DOMAIN_LIMIT"; pass=$((pass+1)); } || { echo "FAIL  log: tidak ada peringatan RAILWAY_DOMAIN_LIMIT"; fail=$((fail+1)); }
grep -q "no provider token configured" /tmp/fase0-backend.log && { echo "PASS  log: peringatan token provider kosong"; pass=$((pass+1)); } || { echo "FAIL  log: tidak ada peringatan token"; fail=$((fail+1)); }

echo
echo "FASE0-VERIFY: PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ] && echo "HASIL: SEMUA CEK FASE 0 LULUS" || echo "HASIL: ADA CEK GAGAL"
exit $((fail ? 1 : 0))
