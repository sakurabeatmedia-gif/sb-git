/**
 * SB Git — tests/reactions.test.ts (Tim SB Git Lanjutan, ronde 6, P1-A / I-1)
 *
 * Validator reaksi di backend/src/routes/reactions.ts: 8 emoji GitHub
 * (+1, -1, laugh, hooray, confused, heart, rocket, eyes) dan 6 jenis
 * subjek (issue, issue_comment, pr, pr_comment, discussion,
 * discussion_comment). Yang lain harus ditolak — supaya tidak ada
 * content/subjek liar yang masuk ke tabel reactions.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=test-secret-yang-panjang-minimal-32-karakter npx tsx tests/reactions.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * CATATAN ENV: impor reactions.ts menarik collab-shared, yang menuntut
 * ADMIN_JWT_SECRET ≥32 karakter saat import (bukan secret sungguhan —
 * nilai dummy di atas cukup karena tes ini tidak menyentuh JWT/DB).
 * ALLOW_INSECURE_DEFAULTS=true TIDAK cukup di sini (itu hanya berlaku
 * untuk backend/src/env.ts, bukan collab-shared).
 *
 * TANPA Postgres: fungsi ini murni, tidak menyentuh DB/git. Perilaku
 * toggle + hitungan + validasi kepemilikan subjek diuji end-to-end
 * lewat backend lokal (lihat laporan ronde 6 P1-A).
 */
import {
  REACTION_CONTENTS,
  REACTION_EMOJI,
  REACTION_SUBJECT_TYPES,
  isValidReactionContent,
  isValidReactionSubjectType,
} from "../src/routes/reactions";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

// 1. Delapan content GitHub — tidak lebih, tidak kurang, urutan tetap.
check(
  "8 reaction contents ala GitHub",
  JSON.stringify(REACTION_CONTENTS) ===
    JSON.stringify(["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"]),
);
for (const c of REACTION_CONTENTS) {
  check(`emoji ada untuk ${c}`, typeof REACTION_EMOJI[c] === "string" && REACTION_EMOJI[c].length > 0);
}
check("tepat 8 emoji", Object.keys(REACTION_EMOJI).length === 8);

// 2. Content valid diterima.
for (const c of ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"]) {
  check(`content valid: ${c}`, isValidReactionContent(c));
}

// 3. Content liar ditolak (termasuk emoji mentah, huruf besar, kosong).
for (const c of ["👍", "like", "LAUGH", "+2", "", "null", 1, null, undefined, {}, []]) {
  check(`content ditolak: ${JSON.stringify(c)}`, !isValidReactionContent(c));
}

// 4. Enam jenis subjek — issue/PR/komentar/diskusi.
check(
  "6 subject types",
  JSON.stringify(REACTION_SUBJECT_TYPES) ===
    JSON.stringify(["issue", "issue_comment", "pr", "pr_comment", "discussion", "discussion_comment"]),
);
for (const t of REACTION_SUBJECT_TYPES) {
  check(`subject valid: ${t}`, isValidReactionSubjectType(t));
}
for (const t of ["repo", "user", "comment", "review", "Issue", "", null, undefined]) {
  check(`subject ditolak: ${JSON.stringify(t)}`, !isValidReactionSubjectType(t));
}

if (failures) {
  console.log(`reactions.test: ${failures} FAIL`);
  process.exit(1);
}
console.log("reactions.test: ALL PASS");
