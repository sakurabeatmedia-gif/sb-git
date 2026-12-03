// sb-pages-host-rewrite: *.pages.sbmedia.my.id -> SB Git Pages (sb-git-pages)
//
// Jalur gratis (a) Fase 2 — wildcard Pages TANPA registrasi wildcard di
// Railway (Trial hanya 1 custom domain/service, wildcard terblokir).
//
// Cara kerja:
//   1. Cloudflare route `*.pages.sbmedia.my.id/*` mengarahkan request ke
//      Worker ini (butuh DNS `*.pages` CNAME proxied -> pages.sbmedia.my.id).
//   2. Worker meneruskan request ke origin Railway yang SUDAH terdaftar,
//      https://pages.sbmedia.my.id/<path>, sehingga TLS SNI + header Host
//      di origin selalu nama terdaftar (Railway menolak Host/SNI yang
//      tidak terdaftar — dibuktikan live 2026-12-03: Host override ->
//      curl 52 empty reply; SNI subdomain -> 000).
//   3. Hostname asli disampaikan lewat header KUSTOM
//      `X-SbGit-Original-Host` + `X-SbGit-Edge-Secret` (jalur B,
//      backend/src/domains/host.ts). Railway MENIMPA X-Forwarded-Host di
//      setiap request, jadi header itu TIDAK PERNAH dipakai.
//   4. Aplikasi hanya percaya header itu bila secret cocok dengan
//      SBGIT_EDGE_SECRET di service sb-git-pages; tanpa secret / secret
//      salah -> 404 fail-closed (dibuktikan live 2026-12-03).
//
// Secret TIDAK PERNAH ditulis di file ini. Secret dipasang sebagai
// Worker secret (binding `SBGIT_EDGE_SECRET`) via API Cloudflare:
//   PUT /accounts/{id}/workers/scripts/sb-pages-host-rewrite/secrets
//   (multipart: name=SBGIT_EDGE_SECRET, value=<64-hex yang SAMA dengan
//   variabel SBGIT_EDGE_SECRET di KEDUA service Railway sb-git +
//   sb-git-pages). Tanpa secret itu Worker menjawab 503 dan TIDAK
//   meneruskan apa pun ke origin.
//
// JANGAN sentuh: route sb-site-proxy (sbmedia.my.id/*), CNAME pages
// (DNS-only), TXT _railway-verify.pages, record paas.
const UPSTREAM_ORIGIN = 'https://pages.sbmedia.my.id';

function edgeSecret() {
  // Service-worker format: secret binding muncul sebagai global.
  // Modules format: env.SBGIT_EDGE_SECRET (lihat handle() bila di-port).
  const v = globalThis.SBGIT_EDGE_SECRET;
  return typeof v === 'string' ? v : '';
}

async function handle(req) {
  const url = new URL(req.url);
  const originalHost = url.hostname.toLowerCase();
  const secret = edgeSecret();
  if (!secret) {
    return new Response('SB Git Pages edge belum dikonfigurasi (secret hilang)', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  const upstreamUrl = UPSTREAM_ORIGIN + url.pathname + url.search;
  const headers = new Headers(req.headers);
  headers.set('X-SbGit-Original-Host', originalHost);
  headers.set('X-SbGit-Edge-Secret', secret);
  let res = await fetch(upstreamUrl, {
    method: req.method,
    headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
    redirect: 'manual',
  });
  const outHeaders = new Headers(res.headers);
  const loc = outHeaders.get('location');
  if (loc) {
    // Redirect dari origin (mis. 308) yang menunjuk origin terdaftar
    // ditulis ulang ke hostname asli pengunjung.
    outHeaders.set('location', loc.split(UPSTREAM_ORIGIN).join('https://' + originalHost));
  }
  const ct = outHeaders.get('content-type') || '';
  if (ct.includes('text/html')) {
    let text = await res.text();
    text = text.split(UPSTREAM_ORIGIN).join('https://' + originalHost);
    outHeaders.delete('content-length');
    return new Response(text, { status: res.status, statusText: res.statusText, headers: outHeaders });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
}

if (typeof addEventListener === 'function') {
  addEventListener('fetch', (event) => {
    event.respondWith(handle(event.request));
  });
}

// Ekspor untuk tes lokal (node): bukan bagian runtime Worker.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { handle, UPSTREAM_ORIGIN };
}
