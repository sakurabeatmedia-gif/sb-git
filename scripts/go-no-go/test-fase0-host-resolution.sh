#!/usr/bin/env bash
# Fixture + jalankan 12 cek host-resolution lokal (uji #1 + #3, Fase 0).
# Backend sungguhan di :3101 + Postgres uji sbgit_fase0 (fresh) + fixture:
# user fikri-sbmedia, repo publik repo2 (marker WILDCARD) + sbmedia-website
# (marker HOST-REWRITE) + repo privat privat1; custom_domains aktif
# uji-domain.sbmedia.my.id -> sbmedia-website.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"  # root repo (skrip di scripts/go-no-go/)
BASE="http://127.0.0.1:3101"
REPOS_DIR="/tmp/sbgit-fase0-repos"
EDGE="test-secret-2026-12-02"
rm -rf "$REPOS_DIR"
sudo -u postgres psql -c "DROP DATABASE IF EXISTS sbgit_fase0;" -c "CREATE DATABASE sbgit_fase0 OWNER sbgit_test;" >/dev/null
cd "$ROOT/backend" || exit 1
PORT=3101 DATABASE_URL="postgres://sbgit_test:fase0-test@127.0.0.1:5432/sbgit_fase0" \
  REPOS_DIR="$REPOS_DIR" ADMIN_JWT_SECRET="$(openssl rand -hex 32)" SBGIT_EDGE_SECRET="$EDGE" \
  PUBLIC_URL="" nohup ./node_modules/.bin/tsx src/index.ts > /tmp/fase0-hostres-backend.log 2>&1 &
BEPID=$!
trap 'kill $BEPID 2>/dev/null' EXIT
for i in $(seq 1 40); do curl -s "$BASE/health" >/dev/null 2>&1 && break; sleep 1; done

TOKEN="$(curl -s -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' \
  -d '{"username":"fikri-sbmedia","email":"fikri-sbmedia@example.com","password":"fase0-password-123"}' | jq -r '.token // empty')"
[ -z "$TOKEN" ] && { echo "signup gagal"; exit 1; }
mk_repo() { # name visibility
  curl -s -X POST "$BASE/api/v1/repos" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"visibility\":\"$2\"}" | jq -r .repo.id
}
publish() { # bare-path marker
  local bare="$1" marker="$2" w
  w="$(mktemp -d)"
  git clone -q "$bare" "$w/w" 2>/dev/null
  git -C "$w/w" config user.name fase0; git -C "$w/w" config user.email fase0@example.com
  git -C "$w/w" checkout -q --orphan gh-pages
  git -C "$w/w" rm -rfq . 2>/dev/null; echo "<h1>$marker</h1>" > "$w/w/index.html"
  git -C "$w/w" add .; git -C "$w/w" commit -qm "pages"; git -C "$w/w" push -q origin gh-pages
  rm -rf "$w"
}
ID_REPO2="$(mk_repo repo2 public)"
ID_WEB="$(mk_repo sbmedia-website public)"
ID_PRIV="$(mk_repo privat1 private)"
echo "repo2=$ID_REPO2 web=$ID_WEB privat=$ID_PRIV"
publish "$REPOS_DIR/fikri-sbmedia/repo2.git" "UJI-WILDCARD-OK-2026-12-02"
publish "$REPOS_DIR/fikri-sbmedia/sbmedia-website.git" "UJI-HOST-REWRITE-OK-2026-12-02"
sudo -u postgres psql -d sbgit_fase0 -c "INSERT INTO custom_domains (repo_id, owner_id, hostname, kind, provider, status, created_by) VALUES ('$ID_WEB', (SELECT id FROM users WHERE username='fikri-sbmedia'), 'uji-domain.sbmedia.my.id', 'custom', 'cloudflare', 'aktif', (SELECT id FROM users WHERE username='fikri-sbmedia'));" >/dev/null
echo "== jalankan test-local-host-resolution.sh =="
BASE_URL="$BASE" EDGE_SECRET="$EDGE" bash "$ROOT/scripts/go-no-go/test-local-host-resolution.sh"
