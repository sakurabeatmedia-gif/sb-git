/**
 * SB Git — tests/graphql.test.ts (Tim SB Git Lanjutan, ronde 6, P2-C)
 *
 * Tes MURNI GraphQL API (tanpa Postgres, tanpa git): skema bisa dibangun,
 * introspeksi menjawab, contoh query dari docs/GraphQL.md valid terhadap
 * skema, query tidak valid ditolak, dan helper cursor round-trip.
 *
 * Dijalankan:  cd backend && npx tsx tests/graphql.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * Uji live end-to-end (butuh Postgres + migrasi) ada di
 * tests/graphql-e2e.test.ts.
 */
import { graphql, buildSchema } from "graphql";
import { GQL_SDL } from "../src/graphql/schema";
import { validateGql, EXPLORER_HTML, EXPLORER_SAMPLE_QUERY } from "../src/routes/graphql";
import { encodeCursor, decodeCursor } from "../src/graphql/resolvers";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function main() {
  // 1 — skema bisa dibangun dari SDL.
  let schema;
  try {
    schema = buildSchema(GQL_SDL);
    check("skema: buildSchema(GQL_SDL) berhasil", true);
  } catch (err) {
    check("skema: buildSchema(GQL_SDL) berhasil", false, (err as Error).message);
    process.exit(1);
  }

  // 2 — introspeksi aktif: __schema menyebut Query + Mutation + tipe inti.
  const intro = await graphql({
    schema,
    source: "{ __schema { queryType { name } mutationType { name } types { name } } }",
  });
  const types = ((intro.data as { __schema: { types: { name: string }[] } }).__schema.types || []).map((t) => t.name);
  check("introspeksi: queryType = Query", (intro.data as { __schema: { queryType: { name: string } } }).__schema.queryType.name === "Query");
  check("introspeksi: mutationType = Mutation", (intro.data as { __schema: { mutationType: { name: string } } }).__schema.mutationType.name === "Mutation");
  for (const t of ["Repository", "Issue", "PullRequest", "Release", "User", "SearchResultConnection", "GitObject", "Blob", "Commit"]) {
    check(`introspeksi: tipe ${t} ada`, types.includes(t));
  }

  // 3 — introspeksi field Repository menyebut issues/pullRequests/releases/readme/object.
  const repoFields = await graphql({
    schema,
    source: '{ __type(name: "Repository") { fields { name } } }',
  });
  const fieldNames = ((repoFields.data as { __type: { fields: { name: string }[] } }).__type.fields || []).map((f) => f.name);
  for (const f of ["nameWithOwner", "issues", "issue", "pullRequests", "releases", "readme", "object", "stargazers", "viewerHasStarred"]) {
    check(`introspeksi: Repository.${f} ada`, fieldNames.includes(f));
  }

  // 4 — contoh query dari docs + explorer valid terhadap skema.
  const samples = [
    EXPLORER_SAMPLE_QUERY,
    `query { viewer { login repositories(first: 5) { totalCount nodes { name } } } }`,
    `query { repository(owner: "a", name: "b") { nameWithOwner object(expression: "HEAD:README.md") { ... on Blob { text } ... on Commit { oid message } } } }`,
    `query { search(type: ISSUE, query: "bug", first: 10) { totalCount nodes { ... on Issue { number title } } } }`,
    `mutation { createIssue(input: { owner: "a", repository: "b", title: "x" }) { issue { number title } } }`,
    `mutation { addStar(input: { owner: "a", repository: "b" }) { starred repository { stargazerCount } } }`,
    // N-13 — tiap mutation baru harus valid terhadap skema.
    `mutation { createPullRequest(input: { owner: "a", repository: "b", base: "main", head: "feat", title: "x" }) { pullRequest { number title state } } }`,
    `mutation { mergePullRequest(input: { owner: "a", repository: "b", number: 1, method: SQUASH }) { merged sha pullRequest { state } closedIssues } }`,
    `mutation { closePullRequest(input: { owner: "a", repository: "b", number: 1 }) { pullRequest { number state } } }`,
    `mutation { createRepository(input: { name: "baru", description: "d", visibility: PRIVATE, initReadme: true }) { repository { nameWithOwner visibility } } }`,
    `mutation { updateIssue(input: { owner: "a", repository: "b", number: 1, title: "t2", state: CLOSED, labels: ["bug"], assignee: "octocat", milestoneNumber: 2 }) { issue { number title state } } }`,
    `mutation { addReaction(input: { owner: "a", repository: "b", subjectType: ISSUE, subjectId: "00000000-0000-0000-0000-000000000000", content: "+1" }) { reacted reaction { total counts { content count } mine } } }`,
    `mutation { removeReaction(input: { owner: "a", repository: "b", subjectType: ISSUE, subjectId: "00000000-0000-0000-0000-000000000000", content: "heart" }) { reacted reaction { total } } }`,
    `mutation { createRelease(input: { owner: "a", repository: "b", tagName: "v1.0.0", name: "Rilis 1", prerelease: false }) { release { tagName name } } }`,
    `mutation { updateRepository(input: { owner: "a", repository: "b", description: "baru", visibility: PRIVATE }) { repository { description visibility } } }`,
    `mutation { deleteBranch(input: { owner: "a", repository: "b", name: "feat" }) { deleted } }`,
  ];
  samples.forEach((q, i) => {
    const errs = validateGql(q);
    check(`validasi: contoh query #${i + 1} valid`, errs.length === 0, errs.join("; "));
  });

  // 4b — introspeksi: tipe + enum mutation baru ada.
  const mutFields = await graphql({
    schema,
    source: '{ __type(name: "Mutation") { fields { name } } }',
  });
  const mutNames = ((mutFields.data as { __type: { fields: { name: string }[] } }).__type.fields || []).map((f) => f.name);
  for (const f of ["createPullRequest", "mergePullRequest", "closePullRequest", "createRepository", "updateIssue", "addReaction", "removeReaction", "createRelease", "updateRepository", "deleteBranch"]) {
    check(`introspeksi: Mutation.${f} ada`, mutNames.includes(f));
  }
  check("introspeksi: 15 mutation total (5 lama + 10 baru)", mutNames.length === 15, `ada ${mutNames.length}: ${mutNames.join(",")}`);
  const typeNames = await graphql({ schema, source: "{ __schema { types { name } } }" });
  const allTypes = ((typeNames.data as { __schema: { types: { name: string }[] } }).__schema.types || []).map((t) => t.name);
  for (const t of ["MergeMethod", "ReactionSubjectType", "ReactionSummary", "ReactionCount", "CreatePullRequestPayload", "MergePullRequestPayload", "CreateRepositoryPayload", "UpdateIssuePayload", "ReactionPayload", "CreateReleasePayload", "UpdateRepositoryPayload", "DeleteBranchPayload"]) {
    check(`introspeksi: tipe ${t} ada`, allTypes.includes(t));
  }

  // 5 — query tidak valid ditolak (field tidak ada + argumen tidak ada).
  check("validasi: field tidak ada ditolak", validateGql(`{ repository(owner: "a", name: "b") { tidakAda } }`).length > 0);
  check("validasi: argumen tidak ada ditolak", validateGql(`{ repository(owner: "a") { name } }`).length > 0);
  check("validasi: sintaks rusak ditolak", validateGql(`{ repository(`).length > 0);

  // 6 — cursor offset round-trip.
  for (const n of [0, 1, 10, 99]) {
    check(`cursor: round-trip ${n}`, decodeCursor(encodeCursor(n)) === n);
  }
  check("cursor: after kosong = 0", decodeCursor(null) === 0 && decodeCursor("") === 0);
  check("cursor: after sampah = 0", decodeCursor("!!!bukan-base64!!!") === 0);

  // 7 — explorer HTML memuat form + contoh query + fetch ke /graphql.
  check("explorer: ada textarea + tombol Run", EXPLORER_HTML.includes('id="q"') && EXPLORER_HTML.includes('id="run"'));
  check("explorer: fetch POST /graphql", EXPLORER_HTML.includes("fetch('/graphql'") && EXPLORER_HTML.includes("method: 'POST'"));
  check("explorer: memuat contoh query", EXPLORER_HTML.includes("repository(owner:"));
}

main().then(() => {
  if (failures) {
    console.log(`${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log("ALL PASS");
}).catch((err) => {
  console.error("ERROR:", (err as Error).message);
  process.exit(1);
});
