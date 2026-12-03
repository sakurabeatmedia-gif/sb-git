# sb-pages-host-rewrite

Cloudflare Worker untuk wildcard Pages `*.pages.sbmedia.my.id` — jalur
gratis (a) Fase 2. Meneruskan request ke origin Railway yang sudah
terdaftar (`https://pages.sbmedia.my.id/`, SNI + Host terdaftar) sambil
menyampaikan hostname asli lewat `X-SbGit-Original-Host` +
`X-SbGit-Edge-Secret` (jalur B, `backend/src/domains/host.ts`).

- `worker.js` — Worker (service-worker format, pola `sb-site-proxy`).
- `worker.test.js` — tes lokal tanpa jaringan: `node worker.test.js`
  (5/5 lulus 2026-12-03).

Secret TIDAK PERNAH ada di repo ini. Pasang sebagai Worker secret
`SBGIT_EDGE_SECRET` (nilai 64-hex yang SAMA dengan variabel
`SBGIT_EDGE_SECRET` di service Railway `sb-git` + `sb-git-pages`).
Tanpa secret Worker menjawab 503 dan tidak meneruskan apa pun.

Deploy + route + DNS: lihat `~/workspace/sb-git-domain-fase2/ROTASI-SECRET.md`
(di luar repo — berisi prosedur blocker secret + langkah verifikasi).
