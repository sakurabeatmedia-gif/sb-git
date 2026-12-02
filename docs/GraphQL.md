# SB Git — GraphQL API

Paritas dengan GitHub GraphQL API (`api.github.com/graphql`), irisan inti —
ronde 6, P2-C (Tim SB Git Lanjutan). Endpoint dan auth-nya mengikuti REST
SB Git; tidak ada dependensi auth baru.

## Endpoint

| | |
|---|---|
| `POST /graphql` | Endpoint utama. Body JSON `{query, variables?, operationName?}`. Jawaban selalu HTTP 200 bila query bisa dieksekusi; error per-field ada di `errors` (konvensi GraphQL, seperti GitHub). |
| `GET /graphql` | Tanpa `?query=` → explorer HTML sederhana (textarea query + token + Run). Dengan `?query=...&variables=...` → menjalankan query (seperti GitHub). |
| `GET /graphql` (explorer) | Bukan GraphiQL penuh — GraphiQL/Insomnia bisa dipakai dengan menunjuk endpoint ini karena introspeksi aktif. |

## Auth

Sama seperti REST (`docs/API.md`): `Authorization: Bearer <JWT>` (dari
signup/login) atau `Authorization: Bearer <PAT sbgit_pat_...>` (dibuat di
`POST /api/v1/auth/tokens`). Tanpa token, `viewer` = `null` dan repo
publik tetap bisa dibaca; repo privat tidak terlihat sama sekali.

## Aturan akses (sama dengan REST)

- `repository(owner, name)` menjawab **`null`** bila repo tidak ada ATAU
  privat dan pemanggil tidak punya hak baca — keduanya tidak bisa
  dibedakan (seperti GitHub; tidak ada oracle keberadaan repo privat).
- `search` tidak pernah mengembalikan repo privat / issue di repo privat
  yang tidak berhak dilihat pemanggil.
- Mutasi butuh login. `closeIssue` butuh peran Triage ke atas (sama
  seperti `PATCH /issues/:n` di REST). `createIssue`/`addIssueComment`
  boleh dilakukan siapa pun yang login dan bisa membaca repo (sama
  seperti REST `requireRepoInteract`).
- Email pengguna tidak pernah muncul di respons GraphQL (hanya `login`).

## Skema (ringkas)

SDL lengkap: `backend/src/graphql/schema.ts`. Tipe utama:

```graphql
type Query {
  viewer: User
  user(login: String!): User
  repository(owner: String!, name: String!): Repository
  search(type: SearchType = REPOSITORY, query: String!, first: Int = 10, after: String): SearchResultConnection!
}

type Mutation {
  createIssue(input: CreateIssueInput!): CreateIssuePayload
  addIssueComment(input: AddIssueCommentInput!): AddIssueCommentPayload
  closeIssue(input: CloseIssueInput!): CloseIssuePayload
  addStar(input: StarInput!): StarPayload
  removeStar(input: StarInput!): StarPayload
}
```

`Repository` menyediakan: `nameWithOwner`, `owner`, `description`,
`visibility`/`isPrivate`, `defaultBranchRef { name target { oid message
author tree { entries } } }`, `stargazerCount`, `forkCount`,
`watcherCount`, `viewerHasStarred`, `stargazers(first, after)`,
`issues(first, after, states)` + `issue(number)`,
`pullRequests(first, after, states)` + `pullRequest(number)`,
`releases(first, after)`, `readme` (Blob isi README di root branch
default), dan `object(expression: String!)` ala GitHub
(`"HEAD:README.md"` → `Blob`, `"main"` → `Commit`).

`Issue` menyediakan: `number`, `title`, `body`, `state`, `author`,
`assignee`, `labels`, `comments(first, after)`, `closedAt`, `url`.
`PullRequest`: `state` (`OPEN`/`CLOSED`/`MERGED`), `draft`,
`baseRefName`/`headRefName`, `merged`, `reviews`. `Release`: `tagName`,
`name`, `body`, `draft`, `isPrerelease`, `author`.

Pagination: `first` (maks 100) + `after` (cursor offset base64) →
`{ nodes, totalCount, pageInfo { hasNextPage, endCursor } }`.

## Contoh

### Repo + README + issues

```graphql
query {
  repository(owner: "octocat", name: "hello-world") {
    nameWithOwner
    description
    stargazerCount
    readme { text }
    issues(first: 5, states: [OPEN]) {
      totalCount
      nodes {
        number
        title
        state
        author { login }
        comments { totalCount }
      }
    }
  }
}
```

### File / commit lewat `object(expression:)`

```graphql
query {
  repository(owner: "octocat", name: "hello-world") {
    object(expression: "HEAD:README.md") {
      ... on Blob { text }
    }
    object(expression: "main") {
      ... on Commit {
        oid
        message
        author { name email date }
        tree { entries { name type } }
      }
    }
  }
}
```

### Search

```graphql
query {
  search(type: REPOSITORY, query: "sugar", first: 10) {
    totalCount
    nodes {
      ... on Repository { nameWithOwner stargazerCount }
    }
  }
}
```

### Buat issue + komentar (butuh token)

```bash
curl -s -X POST http://127.0.0.1:3001/graphql \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"query":"mutation { createIssue(input: { owner: \"octocat\", repository: \"hello-world\", title: \"Bug pertama\", body: \"langkah repro\" }) { issue { number title state author { login } } } }"}'
```

```graphql
mutation {
  addIssueComment(input: { owner: "octocat", repository: "hello-world", number: 1, body: "komentar pertama" }) {
    comment { body author { login } }
  }
}
```

### Introspeksi

```graphql
query {
  __schema {
    queryType { name }
    mutationType { name }
    types { name }
  }
}
```

## Tes

- `backend/tests/graphql.test.ts` — murni (tanpa DB): skema, introspeksi,
  validasi contoh query, cursor.
- `backend/tests/graphql-e2e.test.ts` — live (butuh Postgres + migrasi):
  viewer, repo publik/privat, README + `object()`, mutasi issue/komentar/
  tutup/star, search, konsistensi dengan REST, explorer HTML.

Jalankan: `cd backend && npx tsx tests/graphql.test.ts`, lalu E2E dengan
`DATABASE_URL=... ADMIN_JWT_SECRET=... npx tsx tests/graphql-e2e.test.ts`
(lihat header file E2E).

## Sisa (belum dikerjakan — bukan klaim selesai)

- `node(id:)` global (GitHub Node interface) belum ada.
- Cursor pagination penuh ala GitHub (connection `edges`/`cursor` per
  node) belum ada — baru `nodes` + `pageInfo` dengan cursor offset.
- Mutasi PR (`createPullRequest`, review, merge), release, dan
  organisasi (`organization { ... }`) belum ada.
- Subscriptions (live update) belum ada.
- Field lanjutan GitHub belum ada: `projects`, `discussions`, `actions`
  (workflow runs), `checks`, `code search` (`type: CODE`), `repository`
  `watchers`, `fork`/`branches`/`tags` sebagai connection, dan `User`
  `followers`/`following`/`pinnedItems`.
- Explorer bawaan minimal (textarea + Run); GraphiQL penuh belum
  dibundel (pakai GraphiQL eksternal yang menunjuk endpoint ini).
