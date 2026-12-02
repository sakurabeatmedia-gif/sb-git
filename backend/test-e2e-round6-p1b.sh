#!/bin/bash
# SB Git ronde 6 batch P1-B — E2E (Tim SB Git Lanjutan).
# Menguji DUA celah paritas: (1) Projects level organisasi,
# (2) notifikasi email via SMTP. Backend lokal :3001 + server SMTP
# tiruan lokal :1025 (scripts/fake-smtp.cjs — TIDAK ada email sungguhan
# yang dikirim ke alamat orang lain; semua alamat @example.local).
#
# Isolasi: database throwaway `sbgit_p1b_e2e` + REPOS_DIR/RELEASES_DIR
# mktemp — database/repo produksi tidak disentuh. Port 3001/1025 harus
# bebas; skrip FAIL bila sudah dipakai (tidak membunuh proses orang lain).
# Setiap langkah mencetak PASS/FAIL; keluar non-zero bila ada yang gagal.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
BASE="http://127.0.0.1:3001"
WORK="$(mktemp -d /tmp/sbgit-p1b-e2e-XXXXXX)"
PASS=0
FAIL=0
FAILED_STEPS=""

step() { # step <name> <command...>: jalankan, hitung PASS/FAIL.
  local name="$1"; shift
  if "$@" >"$WORK/last.out" 2>"$WORK/last.err"; then
    PASS=$((PASS+1)); echo "PASS: $name"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name"
    echo "FAIL: $name"
    echo "--- stdout:"; sed 's/^/    /' "$WORK/last.out" | head -20
    echo "--- stderr:"; sed 's/^/    /' "$WORK/last.err" | head -20
  fi
}

expect() { # expect <name> <http-code> <curl-args...>
  local name="$1"; local want="$2"; shift 2
  local code
  code=$(curl -s -o "$WORK/resp.json" -w "%{http_code}" "$@") || code="000"
  if [ "$code" = "$want" ]; then
    PASS=$((PASS+1)); echo "PASS: $name (HTTP $code)"
  else
    FAIL=$((FAIL+1)); FAILED_STEPS="$FAILED_STEPS
  - $name (mau HTTP $want, dapat $code)"
    echo "FAIL: $name (mau HTTP $want, dapat $code)"
    echo "--- body:"; sed 's/^/    /' "$WORK/resp.json" | head -10
  fi
}

jget() { jq -r "$2" "$1" 2>/dev/null; }

cleanup() {
  if [ -n "${BACKEND_PID:-}" ]; then kill "$BACKEND_PID" 2>/dev/null; wait "$BACKEND_PID" 2>/dev/null; fi
  if [ -n "${SMTP_PID:-}" ]; then kill "$SMTP_PID" 2>/dev/null; wait "$SMTP_PID" 2>/dev/null; fi
  if [ -n "${E2E_MAINT_URL:-}" ] && [ -n "${E2E_DB:-}" ]; then
    psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" 2>/dev/null || true
  fi
  [ -n "${E2E_REPOS_DIR:-}" ] && rm -rf "$E2E_REPOS_DIR"
  [ -n "${E2E_RELEASES_DIR:-}" ] && rm -rf "$E2E_RELEASES_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

cd "$BACKEND" || exit 1
[ -f dist/index.js ] || { echo "dist/index.js missing — run 'npm run build' first"; exit 1; }

# --- isolasi DB (pola test-e2e.sh) ---
E2E_DB="sbgit_p1b_e2e"
E2E_REPOS_DIR="$(mktemp -d /tmp/sbgit-p1b-e2e-repos-XXXXXX)"
E2E_RELEASES_DIR="$(mktemp -d /tmp/sbgit-p1b-e2e-releases-XXXXXX)"
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL=$(grep -E '^DATABASE_URL=' .env 2>/dev/null | cut -d= -f2-)
fi
[ -n "$DATABASE_URL" ] || { echo "FAIL: DATABASE_URL tidak ada (env/.env)"; exit 1; }
mapfile -t _E2E_URLS < <(python3 - "$DATABASE_URL" "$E2E_DB" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1])
for name in ("postgres", sys.argv[2]):
    print(urllib.parse.urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment)))
PY
)
E2E_MAINT_URL="${_E2E_URLS[0]:-}"
E2E_DATABASE_URL="${_E2E_URLS[1]:-}"
if ! psql "$E2E_MAINT_URL" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$E2E_DB\"" \
    -c "CREATE DATABASE \"$E2E_DB\"" >"$WORK/createdb.out" 2>&1; then
  echo "FAIL: tidak bisa membuat database throwaway $E2E_DB"; sed 's/^/  /' "$WORK/createdb.out" | head; exit 1
fi

# --- SMTP tiruan lokal ---
MAIL_DUMP="$WORK/mail.jsonl"
: > "$MAIL_DUMP"
node scripts/fake-smtp.cjs --port 1025 --dump "$MAIL_DUMP" >"$WORK/fake-smtp.log" 2>&1 &
SMTP_PID=$!
sleep 1
step "fake SMTP jalan di :1025" bash -c "grep -q listening '$WORK/fake-smtp.log'"

# --- backend (SMTP env menunjuk ke server tiruan) ---
for _port in 3001 1025; do
  if ss -ltn 2>/dev/null | grep -q ":$_port " && [ "$_port" = "3001" ]; then
    echo "FAIL: port 3001 sudah dipakai — hentikan backend lain dulu"; exit 1
  fi
done
# Throwaway JWT secret (pola test-e2e.sh/test-e2e-collab.sh, commit 7372f69):
# env.ts ALLOW_INSECURE_DEFAULTS only fills its own config, never
# process.env — collab-shared.ts requireSecret() reads process.env
# directly at module load and throws without a real >=32-char secret,
# so a fresh clone + clean env crashes the backend at startup.
# Generate a random per-run throwaway secret when none is supplied
# (never written to a file); a caller-supplied ADMIN_JWT_SECRET is
# respected as-is.
if [ -z "${ADMIN_JWT_SECRET:-}" ]; then
  ADMIN_JWT_SECRET="$(openssl rand -hex 32)"
fi
export ADMIN_JWT_SECRET
PORT=3001 DATABASE_URL="$E2E_DATABASE_URL" REPOS_DIR="$E2E_REPOS_DIR" RELEASES_DIR="$E2E_RELEASES_DIR" \
  RATE_LIMIT_GLOBAL=10000 SMTP_HOST=127.0.0.1 SMTP_PORT=1025 SMTP_SECURE=false \
  SMTP_USER=tester SMTP_PASS=test-pw SMTP_FROM="SB Git <noreply@p1b.local>" \
  node dist/index.js >"$WORK/backend.log" 2>&1 &
BACKEND_PID=$!
for i in $(seq 1 30); do
  if curl -s "$BASE/health" | grep -q '"ok":true'; then break; fi
  sleep 1
done
step "backend /health OK" bash -c "curl -s '$BASE/health' | grep -q '\"ok\":true'"

mail_count() { [ -f "$MAIL_DUMP" ] && wc -l < "$MAIL_DUMP" | tr -d ' ' || echo 0; }
mail_has() { grep -q "$1" "$MAIL_DUMP" 2>/dev/null; }

# --- fixture: 3 pengguna throwaway ---
SUFFIX="$(date +%s)"
ADMIN_U="p1badmin$SUFFIX"; OWNER_U="p1bowner$SUFFIX"; WATCH_U="p1bwatch$SUFFIX"
signup() { # signup <user> <email> -> token di stdout
  curl -s -X POST "$BASE/api/v1/auth/signup" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$1\",\"email\":\"$2\",\"password\":\"P1b-Throwaway-9xQ!\"}" | jq -r '.token // .user.token // empty'
}
ADMIN_TOKEN=$(signup "$ADMIN_U" "$ADMIN_U@example.local")
OWNER_TOKEN=$(signup "$OWNER_U" "$OWNER_U@example.local")
WATCH_TOKEN=$(signup "$WATCH_U" "$WATCH_U@example.local")
step "signup 3 pengguna" bash -c "[ -n '$ADMIN_TOKEN' ] && [ -n '$OWNER_TOKEN' ] && [ -n '$WATCH_TOKEN' ]"
# Jadikan p1badmin site admin (DB throwaway lokal) agar bisa atur SMTP.
psql "$E2E_DATABASE_URL" -q -c "UPDATE users SET is_admin=true WHERE username='$ADMIN_U'" || exit 1

AUTH_ADMIN=(-H "Authorization: Bearer $ADMIN_TOKEN")
AUTH_OWNER=(-H "Authorization: Bearer $OWNER_TOKEN")
AUTH_WATCH=(-H "Authorization: Bearer $WATCH_TOKEN")
CT=(-H 'Content-Type: application/json')

# ============================================================ P1: org projects
ORG="p1b-org-$SUFFIX"
expect "buat org $ORG" 200 -X POST "$BASE/api/v1/orgs" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"slug\":\"$ORG\",\"name\":\"P1B Org\",\"description\":\"org throwaway\"}"
expect "buat repo org $ORG/repo-a" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"name":"repo-a","visibility":"public","init_readme":true}'
expect "buat repo org $ORG/repo-b" 200 -X POST "$BASE/api/v1/orgs/$ORG/repos" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"name":"repo-b","visibility":"public","init_readme":true}'
expect "buat repo personal owner (negatif: bukan repo org)" 201 -X POST "$BASE/api/v1/repos" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"name":"personal-x","visibility":"public","init_readme":true}'

# Issue di kedua repo org.
expect "buat issue #1 di repo-a" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/issues" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"title":"Bug login di repo-a","body":"langkah reproduksi"}'
expect "buat issue #1 di repo-b" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-b/issues" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"title":"Fitur ekspor di repo-b","body":"minta ekspor csv"}'

# Watcher menonton repo-a SEBELUM issue baru dibuat (untuk uji email).
expect "watcher watch repo-a (level all)" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/watch" "${AUTH_WATCH[@]}" "${CT[@]}" \
  -d '{"level":"all"}'

# Proyek org: buat + daftar.
expect "buat proyek org" 200 -X POST "$BASE/api/v1/orgs/$ORG/projects" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"title":"Roadmap Q1","description":"lintas repo"}'
PROJ_ID=$(curl -s "$BASE/api/v1/orgs/$ORG/projects" "${AUTH_OWNER[@]}" | jq -r '.projects[0].id // empty')
step "proyek org terdaftar di list" bash -c "[ -n '$PROJ_ID' ]"
expect "non-anggota tidak bisa list proyek org" 403 "$BASE/api/v1/orgs/$ORG/projects" "${AUTH_WATCH[@]}"

# Tambah item lintas repo: issue repo-a + issue repo-b + draft.
expect "tambah issue repo-a ke proyek org" 200 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"repo\":\"$ORG/repo-a\",\"number\":1}"
expect "tambah issue repo-b ke proyek org" 200 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"repo\":\"$ORG/repo-b\",\"number\":1}"
expect "tambah draft ke proyek org" 200 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"type":"draft","title":"Riset kompetitor"}'
expect "tambah item tanpa repo ditolak" 400 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"type":"issue","number":1}'
expect "tambah issue repo personal (bukan org) ditolak" 400 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"repo\":\"$OWNER_U/personal-x\",\"number\":1}"
expect "tambah issue yang sama dua kali ditolak" 400 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"repo\":\"$ORG/repo-a\",\"number\":1}"
expect "tambah issue nomor tidak ada ditolak" 404 -X POST "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"type\":\"issue\",\"repo\":\"$ORG/repo-a\",\"number\":99}"

curl -s "$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items" "${AUTH_OWNER[@]}" > "$WORK/org-items.json"
step "proyek org berisi 3 item lintas repo" bash -c "[ \"\$(jq -r '.items | length' '$WORK/org-items.json')\" = '3' ] && jq -e '.items[] | select(.issue_repo_name==\"repo-a\")' '$WORK/org-items.json' >/dev/null && jq -e '.items[] | select(.issue_repo_name==\"repo-b\")' '$WORK/org-items.json' >/dev/null"
ITEM_A=$(jq -r '.items[] | select(.issue_repo_name=="repo-a") | .id' "$WORK/org-items.json")
step "pindah item repo-a ke Done" bash -c "curl -s -X PATCH '$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items/$ITEM_A' -H 'Authorization: Bearer $OWNER_TOKEN' -H 'Content-Type: application/json' -d '{\"status\":\"Done\"}' | grep -q '\"status\":\"Done\"'"
step "board org: kolom Done berisi item repo-a" bash -c "curl -s '$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID?view=board' -H 'Authorization: Bearer $OWNER_TOKEN' | jq -e '.board.Done | length == 1' >/dev/null"
step "hapus item draft dari proyek org" bash -c "ID=\$(jq -r '.items[] | select(.item_type==\"draft\") | .id' '$WORK/org-items.json'); [ -n \"\$ID\" ] && curl -s -o /dev/null -w '%{http_code}' -X DELETE '$BASE/api/v1/orgs/$ORG/projects/$PROJ_ID/items/'\"\$ID\" -H 'Authorization: Bearer $OWNER_TOKEN' | grep -q 200"

# Regresi: proyek level repo tetap jalan.
expect "buat proyek repo repo-a" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/projects" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"title":"Board repo-a"}'
REPO_PROJ=$(curl -s "$BASE/api/v1/repos/$ORG/repo-a/projects" "${AUTH_OWNER[@]}" | jq -r '.projects[0].id // empty')
expect "tambah issue ke proyek repo (tanpa repo=)" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/projects/$REPO_PROJ/items" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"type":"issue","number":1}'
step "proyek repo berisi 1 item" bash -c "curl -s '$BASE/api/v1/repos/$ORG/repo-a/projects/$REPO_PROJ/items' -H 'Authorization: Bearer $OWNER_TOKEN' | jq -e '.items | length == 1' >/dev/null"

# ============================================================ P1: email SMTP
expect "SMTP status: configured (dari env)" 200 "$BASE/api/v1/settings/smtp/status" "${AUTH_OWNER[@]}"
step "SMTP status body: configured=true" bash -c "curl -s '$BASE/api/v1/settings/smtp/status' -H 'Authorization: Bearer $OWNER_TOKEN' | grep -q '\"configured\":true'"
expect "GET SMTP config butuh admin" 403 "$BASE/api/v1/settings/smtp" "${AUTH_OWNER[@]}"
expect "GET SMTP config sebagai admin" 200 "$BASE/api/v1/settings/smtp" "${AUTH_ADMIN[@]}"
step "GET SMTP config tidak membocorkan password" bash -c "curl -s '$BASE/api/v1/settings/smtp' -H 'Authorization: Bearer $ADMIN_TOKEN' | grep -q '\"has_password\":true' && ! curl -s '$BASE/api/v1/settings/smtp' -H 'Authorization: Bearer $ADMIN_TOKEN' | grep -qi 'test-pw'"
expect "PUT SMTP ditolak bila sumbernya env" 409 -X PUT "$BASE/api/v1/settings/smtp" "${AUTH_ADMIN[@]}" "${CT[@]}" \
  -d '{"host":"smtp.example.com","port":587}'
expect "SMTP test kirim ke email admin" 200 -X POST "$BASE/api/v1/settings/smtp/test" "${AUTH_ADMIN[@]}" "${CT[@]}" \
  -d '{}'
sleep 1
step "email test tercatat di dump SMTP tiruan" bash -c "grep -q 'Test email' '$MAIL_DUMP' && grep -q '$ADMIN_U@example.local' '$MAIL_DUMP'"

# Preferensi email: baca + ubah.
expect "GET preferensi email watcher" 200 "$BASE/api/v1/settings/notifications/email" "${AUTH_WATCH[@]}"
step "preferensi default: mention aktif" bash -c "curl -s '$BASE/api/v1/settings/notifications/email' -H 'Authorization: Bearer $WATCH_TOKEN' | jq -e '.events.mention == true and .smtp_configured == true' >/dev/null"

# Issue baru di repo yang di-watch -> email new_issue ke watcher.
MAIL_BEFORE=$(mail_count)
expect "owner buat issue #2 di repo-a (watcher menonton)" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/issues" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d '{"title":"Regresi checkout","body":"checkout rusak"}'
sleep 2
step "email new_issue sampai ke watcher" bash -c "grep -q '$WATCH_U@example.local' '$MAIL_DUMP' && grep -q 'New issue #2' '$MAIL_DUMP'"
step "notifikasi in-app new_issue tercatat untuk watcher" bash -c "curl -s '$BASE/api/v1/notifications' -H 'Authorization: Bearer $WATCH_TOKEN' | jq -e '.notifications[] | select(.reason==\"new_issue\")' >/dev/null"

# Mention -> email mention ke watcher.
MAIL_BEFORE=$(mail_count)
expect "owner komentar mention @watcher di issue #2" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/issues/2/comments" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"body\":\"tolong cek @$WATCH_U\"}"
sleep 2
step "email mention sampai ke watcher" bash -c "grep -q 'Mentioned in #2' '$MAIL_DUMP'"

# Watcher mematikan email mention -> mention berikutnya TIDAK mengirim email,
# tapi tercatat skipped_disabled di email_deliveries (jujur, bukan hilang diam-diam).
expect "watcher matikan email mention" 200 -X PUT "$BASE/api/v1/settings/notifications/email" "${AUTH_WATCH[@]}" "${CT[@]}" \
  -d '{"events":{"mention":false}}'
MAIL_BEFORE=$(mail_count)
expect "owner komentar mention kedua @watcher" 200 -X POST "$BASE/api/v1/repos/$ORG/repo-a/issues/2/comments" "${AUTH_OWNER[@]}" "${CT[@]}" \
  -d "{\"body\":\"ping lagi @$WATCH_U\"}"
sleep 2
step "tidak ada email mention kedua (dimatikan)" bash -c "[ \"\$(wc -l < '$MAIL_DUMP' | tr -d ' ')\" = '$MAIL_BEFORE' ]"
step "delivery log mencatat skipped_disabled" bash -c "curl -s '$BASE/api/v1/settings/notifications/email/deliveries' -H 'Authorization: Bearer $WATCH_TOKEN' | jq -e '.deliveries[] | select(.status==\"skipped_disabled\")' >/dev/null"
step "delivery log mencatat sent untuk email yang terkirim" bash -c "curl -s '$BASE/api/v1/settings/notifications/email/deliveries' -H 'Authorization: Bearer $WATCH_TOKEN' | jq -e '.deliveries[] | select(.status==\"sent\")' >/dev/null"

# Tanpa SMTP: probe terpisah (proses tanpa env SMTP_*) — harus skipped_no_smtp.
cat > "$WORK/probe-no-smtp.ts" <<'TS'
import { pool } from "./src/db";
import { deliverEmailForNotification } from "./src/mail";
async function main() {
  // Bersihkan SMTP dari proses ini: env.ts memuat backend/.env saat
  // import (berisi SMTP_HOST tiruan untuk backend dev) — probe ini justru
  // menguji keadaan TANPA SMTP, jadi variabelnya dikosongkan di sini.
  // site_settings di DB throwaway ini kosong, jadi getSmtpConfig()=null.
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
  const u = await pool.query("SELECT id FROM users LIMIT 1");
  const { rows } = await pool.query(
    "INSERT INTO notifications (user_id, type, reason, title) VALUES ($1,'issue','comment','probe no smtp') RETURNING id",
    [u.rows[0].id],
  );
  await deliverEmailForNotification({ id: rows[0].id, userId: u.rows[0].id, reason: "comment", title: "probe no smtp" });
  await new Promise((r) => setTimeout(r, 300));
  const d = await pool.query("SELECT status FROM email_deliveries WHERE notification_id=$1", [rows[0].id]);
  console.log("delivery status:", d.rows[0]?.status);
  if (d.rows[0]?.status !== "skipped_no_smtp") process.exit(1);
  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
TS
cp "$WORK/probe-no-smtp.ts" "$BACKEND/probe-no-smtp.tmp.ts"
step "tanpa SMTP: delivery tercatat skipped_no_smtp" bash -c "cd '$BACKEND' && env -u SMTP_HOST -u SMTP_PORT -u SMTP_USER -u SMTP_PASS -u SMTP_FROM DATABASE_URL='$E2E_DATABASE_URL' npx tsx probe-no-smtp.tmp.ts"
rm -f "$BACKEND/probe-no-smtp.tmp.ts"

echo
echo "== RINGKASAN P1-B: PASS=$PASS FAIL=$FAIL =="
if [ "$FAIL" -gt 0 ]; then echo "GAGAL:$FAILED_STEPS"; exit 1; fi
echo "SEMUA LANGKAH LULUS"
