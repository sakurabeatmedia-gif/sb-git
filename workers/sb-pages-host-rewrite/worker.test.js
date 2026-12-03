// Tes lokal Worker sb-pages-host-rewrite — tanpa jaringan, tanpa secret asli.
// Jalankan: node workers/sb-pages-host-rewrite/worker.test.js
// (memakai secret dummy "test-edge-secret" HANYA untuk tes ini).
const assert = require('node:assert');

// Stub fetch global SEBELUM memuat worker.
let lastFetch = null;
let stubResponse = null;
globalThis.fetch = async (url, opts) => {
  lastFetch = { url, opts };
  return stubResponse;
};

const { handle } = require('./worker.js');

function req(url, method = 'GET') {
  return new Request(url, { method });
}

(async () => {
  // 1. Tanpa secret -> 503, fetch TIDAK dipanggil (fail-closed).
  delete globalThis.SBGIT_EDGE_SECRET;
  lastFetch = null;
  let res = await handle(req('https://fikri-sbmedia-nara-novel.pages.sbmedia.my.id/'));
  assert.strictEqual(res.status, 503);
  assert.strictEqual(lastFetch, null);
  console.log('1. tanpa secret -> 503, tidak fetch: OK');

  // 2. Dengan secret -> fetch ke origin terdaftar + 2 header kustom.
  globalThis.SBGIT_EDGE_SECRET = 'test-edge-secret-0123456789abcdef';
  stubResponse = new Response('<h1>Nara Novel</h1>', {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  });
  res = await handle(req('https://fikri-sbmedia-nara-novel.pages.sbmedia.my.id/docs/?x=1'));
  assert.strictEqual(lastFetch.url, 'https://pages.sbmedia.my.id/docs/?x=1');
  assert.strictEqual(lastFetch.opts.headers.get('X-SbGit-Original-Host'), 'fikri-sbmedia-nara-novel.pages.sbmedia.my.id');
  assert.strictEqual(lastFetch.opts.headers.get('X-SbGit-Edge-Secret'), 'test-edge-secret-0123456789abcdef');
  assert.strictEqual(res.status, 200);
  assert.match(await res.text(), /Nara Novel/);
  console.log('2. forward + header edge benar, upstream = pages.sbmedia.my.id: OK');

  // 3. 404 origin (host tak dikenal) diteruskan apa adanya.
  stubResponse = new Response('Site not found', { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
  res = await handle(req('https://tidak-ada.pages.sbmedia.my.id/'));
  assert.strictEqual(res.status, 404);
  assert.strictEqual(lastFetch.opts.headers.get('X-SbGit-Original-Host'), 'tidak-ada.pages.sbmedia.my.id');
  console.log('3. host tak dikenal -> 404 diteruskan: OK');

  // 4. Location + referensi origin di HTML ditulis ulang ke host asli.
  stubResponse = new Response('<a href="https://pages.sbmedia.my.id/a">x</a>', {
    status: 200, headers: { 'content-type': 'text/html', location: 'https://pages.sbmedia.my.id/b' },
  });
  res = await handle(req('https://fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id/'));
  assert.strictEqual(res.headers.get('location'), 'https://fikri-sbmedia-sbmedia-website.pages.sbmedia.my.id/b');
  assert.match(await res.text(), /https:\/\/fikri-sbmedia-sbmedia-website\.pages\.sbmedia\.my\.id\/a/);
  console.log('4. rewrite Location + HTML origin -> host asli: OK');

  // 5. Aset non-HTML diteruskan sebagai body stream tanpa rewrite.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  stubResponse = new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
  res = await handle(req('https://fikri-sbmedia-nara-novel.pages.sbmedia.my.id/logo.png'));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(new Uint8Array(await res.arrayBuffer()), png);
  console.log('5. aset biner diteruskan utuh: OK');

  console.log('SEMUA TES LOKAL LULUS (5/5)');
})().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
