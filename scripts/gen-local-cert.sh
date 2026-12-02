#!/bin/sh
# Generate a self-signed TLS certificate for local HTTPS testing only.
# Output: <repo>/data/tls/cert.pem + key.pem (git-ignored).
# The certificate covers 127.0.0.1 and localhost. Never use it in production.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/data/tls"
mkdir -p "$OUT"
if [ -f "$OUT/cert.pem" ] && [ -f "$OUT/key.pem" ]; then
  echo "TLS cert already exists in $OUT — remove it first to regenerate."
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$OUT/key.pem" -out "$OUT/cert.pem" -days 365 \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
chmod 600 "$OUT/key.pem"
chmod 644 "$OUT/cert.pem"
echo "Wrote $OUT/cert.pem and $OUT/key.pem"
echo "Start the backend and it will listen on HTTPS port 3443 as well as HTTP 3001."
