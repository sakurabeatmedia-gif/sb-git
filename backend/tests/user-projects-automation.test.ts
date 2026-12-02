/**
 * SB Git — tests/user-projects-automation.test.ts (Tim SB Git Parity, J-3/J-4)
 *
 * Uji end-to-end Projects level user + automation melawan backend
 * sungguhan (Fastify inject + Postgres lokal + git asli). User/repo
 * throwaway milik pengujian sendiri (prefix `pt<process.pid>`) — TIDAK
 * menyentuh repo/data/akun milik orang lain.
 *
 * Dijalankan (dari clone ini):
 *   cd backend
 *   DATABASE_URL=<redacted>
 *   ADMIN_JWT_SECRET=<redacted>
 *   REPOS_DIR=/tmp/.../repos RELEASES_DIR=/tmp/.../releases \
 *   npx tsx tests/user-projects-automation.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal; SKIP bila tidak ada
 * DATABASE_URL — pola yang sama dengan tests/graphql-e2e.test.ts).
 *
 * Yang diuji:
 *   J-3 — CRUD proyek user (/api/v1/user/projects + /users/:u/projects):
 *     buat (201 + field Status default), anon tidak bisa buat (401),
 *     daftar publik anon (200), orang lain tidak bisa ubah/hapus (404),
 *     tambah item issue/draft, item dari repo privat orang lain (404),
 *     custom field, hapus proyek.
 *   J-4 — automation (/api/v1/projects/:id/rules):
 *     validasi tipe/config (400), auto_add di luar jangkauan (400),
 *     label_to_status saat item ditambahkan, issue_closed_to_done lewat
 *     "Run rules now", auto_add saat board dimuat (+ filter label),
 *     disable/enable aturan, pr_merged_to_done, aturan di proyek repo.
 */
import { buildApp } from "../src/index";
import { runMigrations } from "../src/migrate";
import { closeDb } from "../src/db";
import { pool } from "../src/collab-shared";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const SFX = `pt${process.pid}`;
const A = `${SFX}a`; // pemilik proyek + repo publik
const B = `${SFX}b`; // pengguna lain
const REPO = "pt-repo";
const PRIV = "pt-priv";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log("SKIP: DATABASE_URL tidak diset — uji E2E butuh Postgres lokal");
    process.exit(0);
  }
  await runMigrations();
  const app = buildApp();
  await app.ready();

  const rest = async (method: string, url: string, token?: string, payload?: unknown) => {
    const res = await app.inject({
      method: method as "GET" | "POST" | "PATCH" | "DELETE",
      url,
      // JANGAN kirim content-type JSON bila tidak ada body — Fastify
      // menolak "Body cannot be empty when content-type is set to
      // 'application/json'" (400). Dashboard api() berperilaku sama.
      headers: { ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: payload ? JSON.stringify(payload) : undefined,
    });
    let body: unknown = null;
    try { body = JSON.parse(res.body); } catch { /* bukan JSON */ }
    return { status: res.statusCode, body };
  };
  const as = (b: unknown) => b as Record<string, any>;

  // --- setup: 2 user, repo publik A, repo privat B, label + issue ---
  const sa = await rest("POST", "/api/v1/auth/signup", undefined, { username: A, email: `${A}@example.local`, password: "pt-test-pass-123" });
  check("setup: signup A", sa.status === 200 || sa.status === 201, `status=${sa.status}`);
  const tokenA = as(sa.body).token as string;
  const sb = await rest("POST", "/api/v1/auth/signup", undefined, { username: B, email: `${B}@example.local`, password: "pt-test-pass-123" });
  check("setup: signup B", sb.status === 200 || sb.status === 201, `status=${sb.status}`);
  const tokenB = as(sb.body).token as string;
  if (!tokenA || !tokenB) { await app.close(); await closeDb(); process.exit(1); }

  const repo = await rest("POST", "/api/v1/repos", tokenA, { name: REPO, visibility: "public", description: "repo tes projects" });
  check("setup: repo publik A dibuat", repo.status === 201, `status=${repo.status}`);
  const priv = await rest("POST", "/api/v1/repos", tokenB, { name: PRIV, visibility: "private", description: "repo privat B" });
  check("setup: repo privat B dibuat", priv.status === 201, `status=${priv.status}`);
  const privIssue = await rest("POST", `/api/v1/repos/${B}/${PRIV}/issues`, tokenB, { title: "Rahasia B" });
  check("setup: issue di repo privat B", privIssue.status === 200, `status=${privIssue.status}`);

  const label = await rest("POST", `/api/v1/repos/${A}/${REPO}/labels`, tokenA, { name: "wip", color: "fbca04" });
  check("setup: label wip dibuat", label.status === 200, `status=${label.status}`);
  const iss1 = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue berlabel wip", labels: ["wip"] });
  check("setup: issue #1 (label wip)", iss1.status === 200 && as(iss1.body).issue?.number === 1, `status=${iss1.status}`);
  const iss2 = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue polos" });
  check("setup: issue #2", iss2.status === 200 && as(iss2.body).issue?.number === 2, `status=${iss2.status}`);

  const itemsOf = async (projectId: string, token?: string) => {
    const r = await rest("GET", `/api/v1/users/${A}/projects/${projectId}/items`, token);
    return (as(r.body).items || []) as Record<string, any>[];
  };

  // ============================ J-3 ============================
  const created = await rest("POST", "/api/v1/user/projects", tokenA, { title: "Proyek user A", description: "board pribadi" });
  check("J-3: buat proyek user (200)", created.status === 200, `status=${created.status} body=${JSON.stringify(created.body).slice(0, 200)}`);
  const p1 = as(created.body).project?.id as string;
  const anonCreate = await rest("POST", "/api/v1/user/projects", undefined, { title: "Anon" });
  check("J-3: anon tidak bisa buat proyek user (401)", anonCreate.status === 401, `status=${anonCreate.status}`);
  const detail = await rest("GET", `/api/v1/users/${A}/projects/${p1}`, undefined);
  check("J-3: detail publik anon: field Status default ada",
    detail.status === 200 && (as(detail.body).fields || []).some((f: any) => f.name === "Status" && f.type === "single_select"),
    `status=${detail.status}`);
  const pubList = await rest("GET", `/api/v1/users/${A}/projects`, undefined);
  check("J-3: daftar publik anon berisi proyek", pubList.status === 200 && (as(pubList.body).projects || []).some((p: any) => p.id === p1));
  const ownList = await rest("GET", "/api/v1/user/projects", tokenA);
  check("J-3: /user/projects milik A berisi proyek", ownList.status === 200 && (as(ownList.body).projects || []).some((p: any) => p.id === p1));
  const otherList = await rest("GET", "/api/v1/user/projects", tokenB);
  check("J-3: /user/projects milik B kosong", otherList.status === 200 && (as(otherList.body).projects || []).length === 0);

  const add1 = await rest("POST", `/api/v1/user/projects/${p1}/items`, tokenA, { type: "issue", number: 1, repo: `${A}/${REPO}` });
  check("J-3: tambah issue #1 ke proyek user", add1.status === 200, `status=${add1.status} body=${JSON.stringify(add1.body).slice(0, 200)}`);
  const addDraft = await rest("POST", `/api/v1/user/projects/${p1}/items`, tokenA, { type: "draft", title: "Ide liar" });
  check("J-3: tambah draft item", addDraft.status === 200, `status=${addDraft.status}`);
  const addPriv = await rest("POST", `/api/v1/user/projects/${p1}/items`, tokenA, { type: "issue", number: 1, repo: `${B}/${PRIV}` });
  check("J-3: issue repo privat orang lain ditolak (404)", addPriv.status === 404, `status=${addPriv.status}`);
  const addOther = await rest("POST", `/api/v1/user/projects/${p1}/items`, tokenB, { type: "draft", title: "Nyusup" });
  check("J-3: orang lain tidak bisa tambah item (404)", addOther.status === 404, `status=${addOther.status}`);
  const field = await rest("POST", `/api/v1/user/projects/${p1}/fields`, tokenA, { name: "Priority", type: "single_select", options: ["P0", "P1"] });
  check("J-3: custom field di proyek user", field.status === 200, `status=${field.status}`);
  const patchItem = await rest("PATCH", `/api/v1/user/projects/${p1}/items/${as(addDraft.body).item?.id}`, tokenA, { status: "In Progress" });
  check("J-3: pindah draft ke In Progress", patchItem.status === 200 && as(patchItem.body).item?.status === "In Progress", `status=${patchItem.status}`);
  const delOther = await rest("DELETE", `/api/v1/user/projects/${p1}`, tokenB);
  check("J-3: orang lain tidak bisa hapus proyek user (404)", delOther.status === 404, `status=${delOther.status}`);

  // ============================ J-4 ============================
  const p2r = await rest("POST", "/api/v1/user/projects", tokenA, { title: "Proyek automation" });
  const p2 = as(p2r.body).project?.id as string;
  check("J-4: setup proyek automation dibuat", p2r.status === 200 && !!p2);

  const badType = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "teleport", config: {} });
  check("J-4: tipe aturan tidak dikenal ditolak (400)", badType.status === 400, `status=${badType.status}`);
  const badAuto = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "auto_add", config: { repo: `${B}/${PRIV}` } });
  check("J-4: auto_add repo privat orang lain ditolak (400)", badAuto.status === 400, `status=${badAuto.status}`);
  const badAuto2 = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "auto_add", config: { repo: "tidak/ada" } });
  check("J-4: auto_add repo tidak ada ditolak (404)", badAuto2.status === 404, `status=${badAuto2.status}`);
  const badLabel = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "label_to_status", config: { label: "wip" } });
  check("J-4: label_to_status tanpa status ditolak (400)", badLabel.status === 400, `status=${badLabel.status}`);

  const rLabel = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "label_to_status", config: { label: "wip", status: "In Progress" } });
  check("J-4: aturan label_to_status dibuat", rLabel.status === 200, `status=${rLabel.status}`);
  const rClosed = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "issue_closed_to_done", config: {} });
  check("J-4: aturan issue_closed_to_done dibuat", rClosed.status === 200, `status=${rClosed.status}`);
  const closedRuleId = as(rClosed.body).rule?.id as string;
  const rulesAnon = await rest("GET", `/api/v1/projects/${p2}/rules`, undefined);
  check("J-4: daftar aturan bisa dibaca anon (proyek user publik)", rulesAnon.status === 200 && (as(rulesAnon.body).rules || []).length === 2);
  const ruleOther = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenB, { type: "issue_closed_to_done", config: {} });
  check("J-4: orang lain tidak bisa buat aturan (403)", ruleOther.status === 403, `status=${ruleOther.status}`);

  // (c) aturan saat item ditambahkan: #1 berlabel wip -> In Progress.
  await rest("POST", `/api/v1/user/projects/${p2}/items`, tokenA, { type: "issue", number: 1, repo: `${A}/${REPO}` });
  let items = await itemsOf(p2, tokenA);
  check("J-4: label_to_status saat tambah item (#1 -> In Progress)",
    items.some((i) => i.issue_number === 1 && i.status === "In Progress"),
    JSON.stringify(items).slice(0, 300));
  // #2 polos ditambah, lalu ditutup -> Run rules now -> Done.
  await rest("POST", `/api/v1/user/projects/${p2}/items`, tokenA, { type: "issue", number: 2, repo: `${A}/${REPO}` });
  const close2 = await rest("PATCH", `/api/v1/repos/${A}/${REPO}/issues/2`, tokenA, { state: "closed" });
  check("J-4: issue #2 ditutup", close2.status === 200, `status=${close2.status}`);
  const run1 = await rest("POST", `/api/v1/projects/${p2}/rules/run`, tokenA, {});
  check("J-4: Run rules now jalan + melaporkan perubahan",
    run1.status === 200 && (as(run1.body).applied as number) >= 1 && Array.isArray(as(run1.body).actions),
    `status=${run1.status} body=${JSON.stringify(run1.body).slice(0, 300)}`);
  items = await itemsOf(p2, tokenA);
  check("J-4: issue_closed_to_done via Run (#2 -> Done)",
    items.some((i) => i.issue_number === 2 && i.status === "Done"),
    JSON.stringify(items).slice(0, 300));

  // (a) auto_add saat board dimuat.
  const rAuto = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "auto_add", config: { repo: `${A}/${REPO}` } });
  check("J-4: aturan auto_add dibuat", rAuto.status === 200, `status=${rAuto.status}`);
  const autoRuleId = as(rAuto.body).rule?.id as string;
  const issN = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue baru untuk auto-add" });
  const nN = as(issN.body).issue?.number as number;
  check("J-4: issue baru dibuat sesudah aturan", issN.status === 200 && typeof nN === "number", `status=${issN.status}`);
  const board = await rest("GET", `/api/v1/users/${A}/projects/${p2}`, tokenA);
  check("J-4: board dimuat (200)", board.status === 200, `status=${board.status}`);
  items = await itemsOf(p2, tokenA);
  check("J-4: auto_add saat board dimuat (issue baru masuk proyek)",
    items.some((i) => i.issue_number === nN && i.status === "Todo"),
    JSON.stringify(items).slice(0, 300));
  // auto_add dengan filter label: hapus dulu aturan tanpa filter supaya
  // hanya aturan berfilter yang berjalan; hanya issue berlabel wip masuk.
  await rest("DELETE", `/api/v1/projects/${p2}/rules/${autoRuleId}`, tokenA);
  const rAutoWip = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "auto_add", config: { repo: `${A}/${REPO}`, labels: ["wip"] } });
  check("J-4: aturan auto_add berfilter label dibuat", rAutoWip.status === 200, `status=${rAutoWip.status}`);
  const issWip = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue wip baru", labels: ["wip"] });
  const nWip = as(issWip.body).issue?.number as number;
  const issPlain = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue tanpa label baru" });
  const nPlain = as(issPlain.body).issue?.number as number;
  await rest("GET", `/api/v1/users/${A}/projects/${p2}`, tokenA); // picu auto_add
  items = await itemsOf(p2, tokenA);
  check("J-4: auto_add filter label: issue wip masuk",
    items.some((i) => i.issue_number === nWip),
    JSON.stringify(items).slice(0, 300));
  check("J-4: auto_add filter label: issue wip ikut aturan label -> In Progress",
    items.some((i) => i.issue_number === nWip && i.status === "In Progress"),
    JSON.stringify(items).slice(0, 300));
  check("J-4: auto_add filter label: issue tanpa label TIDAK masuk",
    !items.some((i) => i.issue_number === nPlain),
    JSON.stringify(items).slice(0, 300));
  await rest("DELETE", `/api/v1/projects/${p2}/rules/${as(rAutoWip.body).rule?.id}`, tokenA);

  // disable/enable aturan.
  const iss8 = await rest("POST", `/api/v1/repos/${A}/${REPO}/issues`, tokenA, { title: "Issue disable test" });
  const n8 = as(iss8.body).issue?.number as number;
  await rest("POST", `/api/v1/user/projects/${p2}/items`, tokenA, { type: "issue", number: n8, repo: `${A}/${REPO}` });
  await rest("PATCH", `/api/v1/repos/${A}/${REPO}/issues/${n8}`, tokenA, { state: "closed" });
  const dis = await rest("PATCH", `/api/v1/projects/${p2}/rules/${closedRuleId}`, tokenA, { enabled: false });
  check("J-4: aturan bisa di-disable", dis.status === 200 && as(dis.body).rule?.enabled === false, `status=${dis.status}`);
  await rest("POST", `/api/v1/projects/${p2}/rules/run`, tokenA, {});
  items = await itemsOf(p2, tokenA);
  check("J-4: aturan disabled tidak jalan (issue closed tetap Todo)",
    items.some((i) => i.issue_number === n8 && i.status === "Todo"),
    JSON.stringify(items).slice(0, 300));
  const ena = await rest("PATCH", `/api/v1/projects/${p2}/rules/${closedRuleId}`, tokenA, { enabled: true });
  check("J-4: aturan bisa di-enable lagi", ena.status === 200 && as(ena.body).rule?.enabled === true);
  await rest("POST", `/api/v1/projects/${p2}/rules/run`, tokenA, {});
  items = await itemsOf(p2, tokenA);
  check("J-4: aturan di-enable lalu Run -> Done",
    items.some((i) => i.issue_number === n8 && i.status === "Done"),
    JSON.stringify(items).slice(0, 300));

  // pr_merged_to_done (baris PR disisipkan langsung — endpoint merge
  // sudah diuji tim lain; yang diuji di sini mesin aturannya).
  const prRows = await pool.query("SELECT id FROM repos WHERE owner_id=(SELECT id FROM users WHERE username=$1) AND name=$2", [A, REPO]);
  const repoId = prRows.rows[0].id as string;
  const author = await pool.query("SELECT id FROM users WHERE username=$1", [A]);
  const prIns = await pool.query(
    "INSERT INTO prs (repo_id, number, title, state, base_branch, head_branch, author_id, merged_at) VALUES ($1, 1, 'PR merge test', 'merged', 'main', 'feat', $2, now()) RETURNING id",
    [repoId, author.rows[0].id],
  );
  const prId = prIns.rows[0].id as string;
  const rMerged = await rest("POST", `/api/v1/projects/${p2}/rules`, tokenA, { type: "pr_merged_to_done", config: {} });
  check("J-4: aturan pr_merged_to_done dibuat", rMerged.status === 200, `status=${rMerged.status}`);
  const addPr = await rest("POST", `/api/v1/user/projects/${p2}/items`, tokenA, { type: "pr", number: 1, repo: `${A}/${REPO}` });
  check("J-4: PR merged ditambah sebagai item", addPr.status === 200, `status=${addPr.status}`);
  items = await itemsOf(p2, tokenA);
  check("J-4: pr_merged_to_done saat tambah item (PR -> Done)",
    items.some((i) => i.pr_number === 1 && i.status === "Done"),
    JSON.stringify(items).slice(0, 300));
  void prId;

  // Aturan juga jalan di proyek level repo (namespace rules satu pintu).
  const repoProj = await rest("POST", `/api/v1/repos/${A}/${REPO}/projects`, tokenA, { title: "Repo board" });
  check("J-4: proyek repo dibuat", repoProj.status === 200, `status=${repoProj.status}`);
  const rpId = as(repoProj.body).project?.id as string;
  const rr = await rest("POST", `/api/v1/projects/${rpId}/rules`, tokenA, { type: "issue_closed_to_done", config: {} });
  check("J-4: aturan di proyek repo dibuat", rr.status === 200, `status=${rr.status}`);
  const rrun = await rest("POST", `/api/v1/projects/${rpId}/rules/run`, tokenA, {});
  check("J-4: Run rules di proyek repo jalan", rrun.status === 200 && typeof as(rrun.body).applied === "number");

  // Bersih-bersih J-3: hapus proyek user.
  const delP1 = await rest("DELETE", `/api/v1/user/projects/${p1}`, tokenA);
  check("J-3: hapus proyek user milik sendiri (200)", delP1.status === 200, `status=${delP1.status}`);
  const gone = await rest("GET", `/api/v1/users/${A}/projects/${p1}`, undefined);
  check("J-3: proyek yang dihapus tidak ditemukan lagi (404)", gone.status === 404, `status=${gone.status}`);

  await app.close();
  await closeDb();
  console.log(failures === 0 ? `\nSEMUA ${"PASS"} — user-projects-automation.test.ts lolos` : `\n${failures} cek GAGAL`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error("FATAL:", err);
  try { await closeDb(); } catch { /* abaikan */ }
  process.exit(1);
});
