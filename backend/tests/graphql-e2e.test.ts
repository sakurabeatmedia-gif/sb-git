/**
 * SB Git — tests/graphql-e2e.test.ts (Tim SB Git Lanjutan, ronde 6, P2-C)
 *
 * Uji end-to-end GraphQL API melawan backend sungguhan (Fastify inject +
 * Postgres lokal + git asli). Repo throwaway milik pengujian sendiri
 * (user `gqltester`, repo `gql-pub` publik + `gql-priv` privat) — TIDAK
 * menyentuh repo/data/akun milik orang lain.
 *
 * Dijalankan (dari clone ini):
 *   cd backend
 *   DATABASE_URL=postgres://sbgit_p2c:<pass>@127.0.0.1:5432/sbgit_r6_p2c \
 *   ADMIN_JWT_SECRET=<secret-32+-karakter> \
 *   REPOS_DIR=/tmp/.../repos RELEASES_DIR=/tmp/.../releases \
 *   npx tsx tests/graphql-e2e.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * Yang diuji:
 *   1. Introspeksi jalan (anon).
 *   2. viewer anon null / login benar.
 *   3. repository publik (anon): nama, README, object() Blob + Commit,
 *      defaultBranchRef, stargazerCount.
 *   4. Mutasi createIssue + addIssueComment + closeIssue; hasil konsisten
 *      dengan REST (GET /api/v1/.../issues).
 *   5. search repo (anon: privat tidak muncul; owner: muncul) + search issue.
 *   6. Repo privat sebagai anon -> null; sebagai owner -> terlihat.
 *   7. Mutasi tanpa login -> error Authentication required.
 *   8. addStar/removeStar + stargazerCount.
 *   9. GET /graphql: explorer HTML + ?query= jalan.
 *  10. Query tidak valid -> errors.
 *  11. (N-13) Mutation baru: createRepository, updateRepository,
 *      updateIssue, addReaction/removeReaction, createRelease,
 *      createPullRequest, mergePullRequest, closePullRequest,
 *      deleteBranch — efeknya diverifikasi lewat REST/git.
 */
import { buildApp } from "../src/index";
import { runMigrations } from "../src/migrate";
import { closeDb } from "../src/db";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const USER = "gqltester";
const EMAIL = "gqltester@example.local";
const PASS = "gql-test-pass-123";
const PUB = "gql-pub";
const PRIV = "gql-priv";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log("SKIP: DATABASE_URL tidak diset — uji E2E butuh Postgres lokal");
    process.exit(0);
  }
  await runMigrations();
  const app = buildApp();
  await app.ready();

  const gql = async (query: string, token?: string, variables?: Record<string, unknown>) => {
    const res = await app.inject({
      method: "POST",
      url: "/graphql",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: { query, variables },
    });
    return { status: res.statusCode, body: JSON.parse(res.body) as { data?: Record<string, unknown>; errors?: { message: string }[] } };
  };
  const rest = async (method: string, url: string, token?: string, payload?: unknown) => {
    const res = await app.inject({
      method: method as "GET" | "POST" | "PATCH" | "DELETE",
      url,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: payload ? JSON.stringify(payload) : undefined,
    });
    let body: unknown = null;
    try { body = JSON.parse(res.body); } catch { /* bukan JSON */ }
    return { status: res.statusCode, body };
  };

  // --- setup: signup + 2 repo + README ---
  const signup = await rest("POST", "/api/v1/auth/signup", undefined, { username: USER, email: EMAIL, password: PASS });
  check("setup: signup 200/201", signup.status === 200 || signup.status === 201, `status=${signup.status} body=${JSON.stringify(signup.body).slice(0, 200)}`);
  const token = (signup.body as { token?: string }).token || "";
  check("setup: token didapat", !!token);
  if (!token) { await app.close(); await closeDb(); process.exit(1); }

  const mkRepo = async (name: string, visibility: string) =>
    rest("POST", "/api/v1/repos", token, { name, visibility, description: `repo tes GraphQL ${name}` });
  const pub = await mkRepo(PUB, "public");
  check("setup: repo publik dibuat", pub.status === 201, `status=${pub.status}`);
  const priv = await mkRepo(PRIV, "private");
  check("setup: repo privat dibuat", priv.status === 201, `status=${priv.status}`);

  const readme = await rest("POST", `/api/v1/repos/${USER}/${PUB}/git/files`, token,
    { path: "README.md", content: "# Halo GraphQL\n\nRepo tes GraphQL SB Git.\n", message: "Add README", mode: "create" });
  check("setup: README.md di-commit", readme.status === 201, `status=${readme.status} body=${JSON.stringify(readme.body).slice(0, 200)}`);

  // 1 — introspeksi (anon).
  const intro = await gql("{ __schema { queryType { name } mutationType { name } } }");
  check("introspeksi: queryType Query + mutationType Mutation",
    (intro.body.data as { __schema: { queryType: { name: string }; mutationType: { name: string } } }).__schema?.queryType?.name === "Query" &&
    (intro.body.data as { __schema: { mutationType: { name: string } } }).__schema?.mutationType?.name === "Mutation",
    JSON.stringify(intro.body).slice(0, 300));

  // 2 — viewer.
  const anonViewer = await gql("{ viewer { login } }");
  check("viewer anon = null", (anonViewer.body.data as { viewer: unknown }).viewer === null);
  const me = await gql("{ viewer { login } }", token);
  check("viewer login = gqltester", (me.body.data as { viewer: { login: string } }).viewer?.login === USER, JSON.stringify(me.body).slice(0, 200));

  // 3 — repository publik (anon): file + README + object().
  const repoQ = `{
    repository(owner: "${USER}", name: "${PUB}") {
      nameWithOwner description visibility stargazerCount
      defaultBranchRef { name target { oid message } }
      readme { text }
      blob: object(expression: "HEAD:README.md") { ... on Blob { text } }
      commit: object(expression: "main") { ... on Commit { oid message } }
      issues { totalCount }
    }
  }`;
  const repoR = await gql(repoQ);
  const repo = (repoR.body.data as { repository: Record<string, unknown> }).repository;
  check("repo publik anon: terlihat", !!repo, JSON.stringify(repoR.body).slice(0, 300));
  check("repo publik: nameWithOwner", repo?.nameWithOwner === `${USER}/${PUB}`);
  check("repo publik: visibility PUBLIC", repo?.visibility === "PUBLIC");
  check("repo publik: readme berisi 'Halo GraphQL'", typeof (repo?.readme as { text?: string })?.text === "string" && ((repo?.readme as { text: string }).text.includes("Halo GraphQL")));
  check("repo publik: object(HEAD:README.md) Blob", typeof (repo?.blob as { text?: string })?.text === "string" && ((repo?.blob as { text: string }).text.includes("Halo GraphQL")));
  check("repo publik: object(main) Commit oid 40-hex", /^[0-9a-f]{40}$/.test(((repo?.commit as { oid?: string })?.oid || "")));
  check("repo publik: defaultBranchRef main", (repo?.defaultBranchRef as { name?: string })?.name === "main");
  check("repo publik: issues totalCount 0", (repo?.issues as { totalCount?: number })?.totalCount === 0);

  // 4 — mutasi issue + komentar + tutup; konsisten dengan REST.
  const created = await gql(
    `mutation { createIssue(input: { owner: "${USER}", repository: "${PUB}", title: "Bug GraphQL pertama", body: "langkah repro" }) { issue { number title state author { login } } } }`,
    token,
  );
  const issue = (created.body.data as { createIssue: { issue: Record<string, unknown> } }).createIssue?.issue;
  check("createIssue: number 1 + title", issue?.number === 1 && issue?.title === "Bug GraphQL pertama", JSON.stringify(created.body).slice(0, 300));
  check("createIssue: author = gqltester", (issue?.author as { login?: string })?.login === USER);

  const commented = await gql(
    `mutation { addIssueComment(input: { owner: "${USER}", repository: "${PUB}", number: 1, body: "komentar pertama" }) { comment { body author { login } } } }`,
    token,
  );
  check("addIssueComment: body + author",
    (commented.body.data as { addIssueComment: { comment: { body: string; author: { login: string } } } }).addIssueComment?.comment?.body === "komentar pertama",
    JSON.stringify(commented.body).slice(0, 300));

  const issueQ = await gql(`{ repository(owner: "${USER}", name: "${PUB}") { issue(number: 1) { number title comments { totalCount nodes { body } } } } }`, token);
  const issueGot = (issueQ.body.data as { repository: { issue: { comments: { totalCount: number; nodes: { body: string }[] } } } }).repository?.issue;
  check("issue(1): comments totalCount 1", issueGot?.comments?.totalCount === 1 && issueGot?.comments?.nodes?.[0]?.body === "komentar pertama");

  const restIssues = await rest("GET", `/api/v1/repos/${USER}/${PUB}/issues?state=all`, token);
  const restList = (restIssues.body as { issues?: { number: number; title: string }[] }).issues || [];
  check("konsistensi REST: issue #1 ada dengan title sama", restList.some((i) => i.number === 1 && i.title === "Bug GraphQL pertama"), JSON.stringify(restIssues.body).slice(0, 300));

  const closed = await gql(
    `mutation { closeIssue(input: { owner: "${USER}", repository: "${PUB}", number: 1 }) { issue { number state } } }`,
    token,
  );
  check("closeIssue: state CLOSED",
    (closed.body.data as { closeIssue: { issue: { state: string } } }).closeIssue?.issue?.state === "CLOSED",
    JSON.stringify(closed.body).slice(0, 200));
  const restIssue1 = await rest("GET", `/api/v1/repos/${USER}/${PUB}/issues/1`, token);
  check("konsistensi REST: issue #1 closed", (restIssue1.body as { issue?: { state?: string } }).issue?.state === "closed");

  // 5 — search.
  const searchAnon = await gql(`{ search(type: REPOSITORY, query: "gql-", first: 10) { totalCount nodes { ... on Repository { name } } } }`);
  const anonNames = ((searchAnon.body.data as { search: { nodes: { name: string }[] } }).search?.nodes || []).map((n) => n.name);
  check("search anon: menemukan gql-pub", anonNames.includes(PUB), JSON.stringify(anonNames));
  check("search anon: TIDAK menemukan gql-priv", !anonNames.includes(PRIV), JSON.stringify(anonNames));
  const searchOwner = await gql(`{ search(type: REPOSITORY, query: "gql-", first: 10) { totalCount nodes { ... on Repository { name } } } }`, token);
  const ownerNames = ((searchOwner.body.data as { search: { nodes: { name: string }[] } }).search?.nodes || []).map((n) => n.name);
  check("search owner: menemukan gql-pub + gql-priv", ownerNames.includes(PUB) && ownerNames.includes(PRIV), JSON.stringify(ownerNames));
  const searchIssue = await gql(`{ search(type: ISSUE, query: "Bug GraphQL", first: 10) { totalCount nodes { ... on Issue { number title } } } }`, token);
  check("search issue: menemukan #1",
    ((searchIssue.body.data as { search: { nodes: { number: number }[] } }).search?.nodes || []).some((n) => n.number === 1),
    JSON.stringify(searchIssue.body).slice(0, 300));

  // 6 — repo privat: anon null, owner terlihat.
  const privAnon = await gql(`{ repository(owner: "${USER}", name: "${PRIV}") { name } }`);
  check("repo privat anon = null", (privAnon.body.data as { repository: unknown }).repository === null, JSON.stringify(privAnon.body).slice(0, 200));
  const privOwner = await gql(`{ repository(owner: "${USER}", name: "${PRIV}") { name visibility } }`, token);
  check("repo privat owner: terlihat + PRIVATE",
    (privOwner.body.data as { repository: { name: string; visibility: string } }).repository?.name === PRIV &&
    (privOwner.body.data as { repository: { visibility: string } }).repository?.visibility === "PRIVATE");

  // 7 — mutasi tanpa login ditolak.
  const noAuth = await gql(`mutation { createIssue(input: { owner: "${USER}", repository: "${PUB}", title: "x" }) { issue { number } } }`);
  check("createIssue anon: error Authentication required",
    (noAuth.body.errors || []).some((e) => e.message.includes("Authentication required")),
    JSON.stringify(noAuth.body).slice(0, 300));

  // 8 — star.
  const starred = await gql(`mutation { addStar(input: { owner: "${USER}", repository: "${PUB}" }) { starred repository { stargazerCount viewerHasStarred } } }`, token);
  const starPayload = (starred.body.data as { addStar: { starred: boolean; repository: { stargazerCount: number; viewerHasStarred: boolean } } }).addStar;
  check("addStar: starred true + count 1", starPayload?.starred === true && starPayload?.repository?.stargazerCount === 1 && starPayload?.repository?.viewerHasStarred === true, JSON.stringify(starred.body).slice(0, 300));
  const unstarred = await gql(`mutation { removeStar(input: { owner: "${USER}", repository: "${PUB}" }) { starred repository { stargazerCount } } }`, token);
  const unstarPayload = (unstarred.body.data as { removeStar: { starred: boolean; repository: { stargazerCount: number } } }).removeStar;
  check("removeStar: starred false + count 0", unstarPayload?.starred === false && unstarPayload?.repository?.stargazerCount === 0);

  // 9 — GET /graphql: explorer + ?query=.
  const explorer = await app.inject({ method: "GET", url: "/graphql" });
  check("GET /graphql: explorer HTML 200", explorer.statusCode === 200 && explorer.body.includes("GraphQL Explorer"));
  const getQ = await app.inject({ method: "GET", url: `/graphql?query=${encodeURIComponent(`{ repository(owner: "${USER}", name: "${PUB}") { name } }`)}` });
  const getQBody = JSON.parse(getQ.body) as { data?: { repository?: { name?: string } } };
  check("GET /graphql?query=: jalan", getQ.statusCode === 200 && getQBody.data?.repository?.name === PUB);

  // 10 — query tidak valid -> errors.
  const bad = await gql("{ repository(owner: \"a\", name: \"b\") { tidakAda } }");
  check("query tidak valid: ada errors", (bad.body.errors || []).length > 0, JSON.stringify(bad.body).slice(0, 200));

  // 11 — N-13: mutation baru, efeknya diverifikasi lewat REST/git
  // (bukan sekadar "200 OK"). Repo gql-pub dipakai ulang; issue #1
  // dari seksi 4 masih ada (closed) dan dipakai updateIssue/reaksi.
  const gqlCreated = await gql(
    `mutation { createRepository(input: { name: "gql-created", description: "dibuat via GraphQL", initReadme: true }) { repository { nameWithOwner description visibility readme { text } } } }`,
    token,
  );
  const createdRepo = (gqlCreated.body.data as { createRepository: { repository: Record<string, unknown> } }).createRepository?.repository;
  check("createRepository: nameWithOwner + PUBLIC",
    createdRepo?.nameWithOwner === `${USER}/gql-created` && createdRepo?.visibility === "PUBLIC",
    JSON.stringify(gqlCreated.body).slice(0, 300));
  check("createRepository: initReadme benar-benar commit README",
    typeof (createdRepo?.readme as { text?: string })?.text === "string" && ((createdRepo?.readme as { text: string }).text.includes("# gql-created")),
    JSON.stringify(gqlCreated.body).slice(0, 300));
  const dupRepo = await gql(`mutation { createRepository(input: { name: "gql-created" }) { repository { name } } }`, token);
  check("createRepository: nama duplikat ditolak", (dupRepo.body.errors || []).length > 0, JSON.stringify(dupRepo.body).slice(0, 200));
  const badName = await gql(`mutation { createRepository(input: { name: "a/b" }) { repository { name } } }`, token);
  check("createRepository: nama tidak valid ditolak", (badName.body.errors || []).length > 0);
  const anonCreateRepo = await gql(`mutation { createRepository(input: { name: "anon-repo" }) { repository { name } } }`);
  check("createRepository anon: error Authentication required",
    (anonCreateRepo.body.errors || []).some((e) => e.message.includes("Authentication required")));

  const updRepo = await gql(
    `mutation { updateRepository(input: { owner: "${USER}", repository: "${PUB}", description: "diubah via GraphQL" }) { repository { nameWithOwner description } } }`,
    token,
  );
  check("updateRepository: deskripsi berubah",
    (updRepo.body.data as { updateRepository: { repository: { description: string } } }).updateRepository?.repository?.description === "diubah via GraphQL",
    JSON.stringify(updRepo.body).slice(0, 300));
  const restRepo = await rest("GET", `/api/v1/repos/${USER}/${PUB}`, token);
  check("konsistensi REST: deskripsi repo ikut berubah",
    ((restRepo.body as { repo?: { description?: string } }).repo?.description) === "diubah via GraphQL",
    JSON.stringify(restRepo.body).slice(0, 300));
  const updRepoAnon = await gql(`mutation { updateRepository(input: { owner: "${USER}", repository: "${PUB}", description: "x" }) { repository { name } } }`);
  check("updateRepository anon: ditolak", (updRepoAnon.body.errors || []).length > 0);

  // updateIssue: label + milestone disiapkan lewat REST.
  const label = await rest("POST", `/api/v1/repos/${USER}/${PUB}/labels`, token, { name: "bug", color: "ff0000" });
  check("setup: label bug dibuat", label.status === 201 || label.status === 200, `status=${label.status}`);
  const ms = await rest("POST", `/api/v1/repos/${USER}/${PUB}/milestones`, token, { title: "M1" });
  const msNumber = (ms.body as { milestone?: { number?: number; id?: string } }).milestone?.number;
  check("setup: milestone M1 dibuat", typeof msNumber === "number", JSON.stringify(ms.body).slice(0, 200));
  const updIssue = await gql(
    `mutation { updateIssue(input: { owner: "${USER}", repository: "${PUB}", number: 1, title: "Bug GraphQL pertama (diubah)", state: OPEN, labels: ["bug"], assignee: "${USER}", milestoneNumber: ${msNumber} }) { issue { number title state assignee { login } labels { nodes { name } } } } }`,
    token,
  );
  const updIssueData = (updIssue.body.data as { updateIssue: { issue: Record<string, unknown> } }).updateIssue?.issue;
  check("updateIssue: title + state OPEN + assignee",
    updIssueData?.title === "Bug GraphQL pertama (diubah)" && updIssueData?.state === "OPEN" &&
    (updIssueData?.assignee as { login?: string })?.login === USER,
    JSON.stringify(updIssue.body).slice(0, 400));
  check("updateIssue: label bug menempel",
    ((updIssueData?.labels as { nodes?: { name: string }[] })?.nodes || []).some((l) => l.name === "bug"),
    JSON.stringify(updIssue.body).slice(0, 400));
  const restIssueUpd = await rest("GET", `/api/v1/repos/${USER}/${PUB}/issues/1`, token);
  const restIssueUpdBody = restIssueUpd.body as { issue?: { title?: string; state?: string; assignee?: string; milestone_id?: string; labels?: { name: string }[] } };
  check("konsistensi REST: issue #1 berubah + milestone menempel",
    restIssueUpdBody.issue?.title === "Bug GraphQL pertama (diubah)" && restIssueUpdBody.issue?.state === "open" &&
    restIssueUpdBody.issue?.assignee === USER && restIssueUpdBody.issue?.milestone_id === (ms.body as { milestone?: { id?: string } }).milestone?.id &&
    (restIssueUpdBody.issue?.labels || []).some((l) => l.name === "bug"),
    JSON.stringify(restIssueUpd.body).slice(0, 400));
  const updIssueBadUser = await gql(`mutation { updateIssue(input: { owner: "${USER}", repository: "${PUB}", number: 1, assignee: "tidak-ada-user" }) { issue { number } } }`, token);
  check("updateIssue: assignee tak dikenal ditolak", (updIssueBadUser.body.errors || []).length > 0);

  // addReaction / removeReaction di issue #1, verifikasi via REST.
  const issueId = (restIssueUpd.body as { issue?: { id?: string } }).issue?.id || "";
  check("setup: id issue #1 didapat", !!issueId);
  const reacted = await gql(
    `mutation { addReaction(input: { owner: "${USER}", repository: "${PUB}", subjectType: ISSUE, subjectId: "${issueId}", content: "+1" }) { reacted reaction { total counts { content count } mine } } }`,
    token,
  );
  const reactData = (reacted.body.data as { addReaction: { reacted: boolean; reaction: { total: number; counts: { content: string; count: number }[]; mine: string[] } } }).addReaction;
  check("addReaction: reacted true + total 1 + mine +1",
    reactData?.reacted === true && reactData?.reaction?.total === 1 &&
    reactData?.reaction?.counts?.some((c) => c.content === "+1" && c.count === 1) &&
    reactData?.reaction?.mine?.includes("+1"),
    JSON.stringify(reacted.body).slice(0, 300));
  const restReactions = await rest("GET", `/api/v1/repos/${USER}/${PUB}/reactions?subject_type=issue&subject_id=${issueId}`, token);
  check("konsistensi REST: reaksi +1 tercatat",
    ((restReactions.body as { reactions?: { counts?: Record<string, number> }[] }).reactions?.[0]?.counts?.["+1"]) === 1,
    JSON.stringify(restReactions.body).slice(0, 300));
  const reactedAgain = await gql(
    `mutation { addReaction(input: { owner: "${USER}", repository: "${PUB}", subjectType: ISSUE, subjectId: "${issueId}", content: "+1" }) { reacted reaction { total } } }`,
    token,
  );
  check("addReaction ganda: tidak dobel (total tetap 1)",
    (reactedAgain.body.data as { addReaction: { reaction: { total: number } } }).addReaction?.reaction?.total === 1);
  const badContent = await gql(
    `mutation { addReaction(input: { owner: "${USER}", repository: "${PUB}", subjectType: ISSUE, subjectId: "${issueId}", content: "bogus" }) { reacted } }`,
    token,
  );
  check("addReaction: content tak valid ditolak", (badContent.body.errors || []).length > 0);
  const unreacted = await gql(
    `mutation { removeReaction(input: { owner: "${USER}", repository: "${PUB}", subjectType: ISSUE, subjectId: "${issueId}", content: "+1" }) { reacted reaction { total } } }`,
    token,
  );
  check("removeReaction: reacted false + total 0",
    (unreacted.body.data as { removeReaction: { reacted: boolean; reaction: { total: number } } }).removeReaction?.reacted === false &&
    (unreacted.body.data as { removeReaction: { reaction: { total: number } } }).removeReaction?.reaction?.total === 0);

  // createRelease: tag git dibuat + baris release ada di REST.
  const rel = await gql(
    `mutation { createRelease(input: { owner: "${USER}", repository: "${PUB}", tagName: "v1.0.0", name: "Rilis 1", body: "catatan rilis" }) { release { tagName name body } } }`,
    token,
  );
  check("createRelease: tagName + name",
    (rel.body.data as { createRelease: { release: { tagName: string; name: string } } }).createRelease?.release?.tagName === "v1.0.0",
    JSON.stringify(rel.body).slice(0, 300));
  const restRels = await rest("GET", `/api/v1/repos/${USER}/${PUB}/releases`, token);
  check("konsistensi REST: release v1.0.0 ada",
    ((restRels.body as { releases?: { tag_name: string }[] }).releases || []).some((r) => r.tag_name === "v1.0.0"),
    JSON.stringify(restRels.body).slice(0, 300));
  const restTags = await rest("GET", `/api/v1/repos/${USER}/${PUB}/git/tags`, token);
  check("konsistensi git: tag v1.0.0 ada",
    ((restTags.body as { tags?: { name: string }[] }).tags || []).some((t) => t.name === "v1.0.0"),
    JSON.stringify(restTags.body).slice(0, 300));
  const dupRel = await gql(`mutation { createRelease(input: { owner: "${USER}", repository: "${PUB}", tagName: "v1.0.0" }) { release { tagName } } }`, token);
  check("createRelease: tag duplikat ditolak", (dupRel.body.errors || []).length > 0);

  // PR: branch feat-x + commit → createPullRequest → merge (git asli) → main berisi file.
  const br = await rest("POST", `/api/v1/repos/${USER}/${PUB}/git/branches`, token, { name: "feat-x" });
  check("setup: branch feat-x dibuat", br.status === 201, `status=${br.status} body=${JSON.stringify(br.body).slice(0, 200)}`);
  const featFile = await rest("POST", `/api/v1/repos/${USER}/${PUB}/git/files`, token,
    { path: "feat.txt", content: "fitur x\n", message: "Add feat.txt", branch: "feat-x", mode: "create" });
  check("setup: feat.txt di-commit ke feat-x", featFile.status === 201, `status=${featFile.status}`);
  const prCreated = await gql(
    `mutation { createPullRequest(input: { owner: "${USER}", repository: "${PUB}", base: "main", head: "feat-x", title: "PR feat x", body: "deskripsi PR" }) { pullRequest { number title state baseRefName headRefName author { login } } } }`,
    token,
  );
  const pr1 = (prCreated.body.data as { createPullRequest: { pullRequest: Record<string, unknown> } }).createPullRequest?.pullRequest;
  check("createPullRequest: number 1 + OPEN + base/head benar",
    pr1?.number === 1 && pr1?.state === "OPEN" && pr1?.baseRefName === "main" && pr1?.headRefName === "feat-x",
    JSON.stringify(prCreated.body).slice(0, 400));
  const restPr1 = await rest("GET", `/api/v1/repos/${USER}/${PUB}/pulls/1`, token);
  check("konsistensi REST: PR #1 open",
    (restPr1.body as { pull?: { state?: string } }).pull?.state === "open");
  const prBadHead = await gql(`mutation { createPullRequest(input: { owner: "${USER}", repository: "${PUB}", base: "main", head: "tidak-ada", title: "x" }) { pullRequest { number } } }`, token);
  check("createPullRequest: head tak ada ditolak", (prBadHead.body.errors || []).length > 0);
  const prAnon = await gql(`mutation { createPullRequest(input: { owner: "${USER}", repository: "${PUB}", base: "main", head: "feat-x", title: "x" }) { pullRequest { number } } }`);
  check("createPullRequest anon: error Authentication required",
    (prAnon.body.errors || []).some((e) => e.message.includes("Authentication required")));

  const merged = await gql(
    `mutation { mergePullRequest(input: { owner: "${USER}", repository: "${PUB}", number: 1, method: MERGE }) { merged sha pullRequest { number state merged } closedIssues } }`,
    token,
  );
  const mergedData = (merged.body.data as { mergePullRequest: { merged: boolean; sha: string; pullRequest: { state: string; merged: boolean } } }).mergePullRequest;
  check("mergePullRequest: merged true + sha 40-hex + state MERGED",
    mergedData?.merged === true && /^[0-9a-f]{40}$/.test(mergedData?.sha || "") &&
    mergedData?.pullRequest?.state === "MERGED" && mergedData?.pullRequest?.merged === true,
    JSON.stringify(merged.body).slice(0, 400));
  const restPrMerged = await rest("GET", `/api/v1/repos/${USER}/${PUB}/pulls/1`, token);
  check("konsistensi REST: PR #1 merged",
    (restPrMerged.body as { pull?: { state?: string } }).pull?.state === "merged");
  const mainTree = await rest("GET", `/api/v1/repos/${USER}/${PUB}/git/tree?ref=main`, token);
  check("konsistensi git: feat.txt mendarat di main sesudah merge",
    ((mainTree.body as { entries?: { path?: string; name?: string }[] }).entries || []).some((e) => e.path === "feat.txt" || e.name === "feat.txt"),
    JSON.stringify(mainTree.body).slice(0, 400));
  const mergedAgain = await gql(`mutation { mergePullRequest(input: { owner: "${USER}", repository: "${PUB}", number: 1 }) { merged } }`, token);
  check("mergePullRequest: PR sudah merged ditolak", (mergedAgain.body.errors || []).length > 0);

  // closePullRequest: PR #2 dibuat lalu ditutup.
  const br2 = await rest("POST", `/api/v1/repos/${USER}/${PUB}/git/branches`, token, { name: "feat-y" });
  check("setup: branch feat-y dibuat", br2.status === 201);
  const featY = await rest("POST", `/api/v1/repos/${USER}/${PUB}/git/files`, token,
    { path: "feat-y.txt", content: "fitur y\n", message: "Add feat-y.txt", branch: "feat-y", mode: "create" });
  check("setup: feat-y.txt di-commit ke feat-y", featY.status === 201);
  const pr2 = await gql(
    `mutation { createPullRequest(input: { owner: "${USER}", repository: "${PUB}", base: "main", head: "feat-y", title: "PR feat y" }) { pullRequest { number state } } }`,
    token,
  );
  check("createPullRequest #2: number 2",
    (pr2.body.data as { createPullRequest: { pullRequest: { number: number } } }).createPullRequest?.pullRequest?.number === 2);
  const closedPr = await gql(
    `mutation { closePullRequest(input: { owner: "${USER}", repository: "${PUB}", number: 2 }) { pullRequest { number state } } }`,
    token,
  );
  check("closePullRequest: state CLOSED",
    (closedPr.body.data as { closePullRequest: { pullRequest: { state: string } } }).closePullRequest?.pullRequest?.state === "CLOSED",
    JSON.stringify(closedPr.body).slice(0, 300));
  const restPr2 = await rest("GET", `/api/v1/repos/${USER}/${PUB}/pulls/2`, token);
  check("konsistensi REST: PR #2 closed",
    (restPr2.body as { pull?: { state?: string } }).pull?.state === "closed");

  // deleteBranch: hapus feat-y (sudah tidak dipakai PR #2 yang closed),
  // default branch tidak boleh dihapus.
  const delBr = await gql(
    `mutation { deleteBranch(input: { owner: "${USER}", repository: "${PUB}", name: "feat-y" }) { deleted } }`,
    token,
  );
  check("deleteBranch: deleted true",
    (delBr.body.data as { deleteBranch: { deleted: boolean } }).deleteBranch?.deleted === true,
    JSON.stringify(delBr.body).slice(0, 200));
  const branches = await rest("GET", `/api/v1/repos/${USER}/${PUB}/git/branches`, token);
  const branchNames = ((branches.body as { branches?: { name: string }[] }).branches || []).map((b) => b.name);
  check("konsistensi git: feat-y hilang dari daftar branch", !branchNames.includes("feat-y") && branchNames.includes("main"), JSON.stringify(branchNames));
  const delDefault = await gql(`mutation { deleteBranch(input: { owner: "${USER}", repository: "${PUB}", name: "main" }) { deleted } }`, token);
  check("deleteBranch: default branch ditolak", (delDefault.body.errors || []).length > 0);
  const delMissing = await gql(`mutation { deleteBranch(input: { owner: "${USER}", repository: "${PUB}", name: "tidak-ada" }) { deleted } }`, token);
  check("deleteBranch: branch tak ada ditolak", (delMissing.body.errors || []).length > 0);

  await app.close();
  await closeDb();
}

main().then(() => {
  if (failures) {
    console.log(`${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("ALL PASS");
}).catch((err) => {
  console.error("ERROR:", (err as Error).stack || (err as Error).message);
  process.exit(1);
});
