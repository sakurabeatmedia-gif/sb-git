/**
 * SB Git — GraphQL API (Tim SB Git Lanjutan, ronde 6, P2-C).
 *
 * Paritas dengan GitHub GraphQL API (api.github.com/graphql), irisan
 * inti: query repository / viewer / user / search + mutasi dasar
 * (createIssue, addIssueComment, closeIssue, addStar, removeStar).
 * Introspeksi aktif (bagian dari pustaka `graphql` — __schema/__type
 * jalan tanpa kode tambahan), jadi klien GraphQL standar (GraphiQL,
 * Insomnia, curl) bisa menjelajahi skema ini.
 *
 * Aturan akses SAMA dengan REST (lihat backend/src/collab-shared.ts):
 * repo privat yang tidak bisa dibaca pemanggil dijawab `null` oleh
 * field `repository` (seperti GitHub: tidak ada beda antara "tidak ada"
 * dan "tidak boleh lihat"), dan search tidak pernah mengembalikan repo
 * privat yang tidak berhak dilihat pemanggil.
 *
 * Yang BELUM ada (sisa, lihat docs/GraphQL.md): cursor pagination
 * penuh (baru `first`/`after` offset sederhana), `node(id:)` global,
 * mutasi PR/review/release, subscriptions, dan sebagian besar field
 * GitHub (projects, discussions, actions, checks).
 */
export const GQL_SDL = /* GraphQL */ `
  """Visibility repo, seperti GitHub."""
  enum RepositoryVisibility {
    PUBLIC
    PRIVATE
  }

  enum IssueState {
    OPEN
    CLOSED
  }

  enum PullRequestState {
    OPEN
    CLOSED
    MERGED
  }

  enum SearchType {
    REPOSITORY
    ISSUE
    USER
  }

  type PageInfo {
    hasNextPage: Boolean!
    endCursor: String
  }

  type User {
    id: ID!
    login: String!
    bio: String
    location: String
    website: String
    company: String
    createdAt: String!
    repositories(first: Int = 10, after: String): RepositoryConnection!
    starredRepositories(first: Int = 10, after: String): RepositoryConnection!
  }

  type Ref {
    name: String!
    target: Commit
  }

  type TreeEntry {
    name: String!
    path: String!
    type: String!
    oid: String
  }

  type Tree {
    entries: [TreeEntry!]!
  }

  type Blob {
    text: String
    byteSize: Int!
  }

  type GitActor {
    name: String!
    email: String!
    date: String
  }

  type Commit {
    oid: String!
    message: String!
    author: GitActor
    tree: Tree
  }

  union GitObject = Blob | Tree | Commit

  type Label {
    id: ID!
    name: String!
    color: String!
    description: String!
  }

  type IssueComment {
    id: ID!
    body: String!
    author: User
    createdAt: String!
    updatedAt: String!
  }

  type Issue {
    id: ID!
    number: Int!
    title: String!
    body: String!
    state: IssueState!
    author: User
    assignee: User
    labels(first: Int = 10): LabelConnection!
    comments(first: Int = 10, after: String): IssueCommentConnection!
    createdAt: String!
    updatedAt: String!
    closedAt: String
    url: String!
  }

  type PullRequestReview {
    id: ID!
    state: String!
    body: String!
    author: User
    createdAt: String!
  }

  type PullRequest {
    id: ID!
    number: Int!
    title: String!
    body: String!
    state: PullRequestState!
    draft: Boolean!
    baseRefName: String!
    headRefName: String!
    author: User
    merged: Boolean!
    mergedAt: String
    reviews(first: Int = 10): PullRequestReviewConnection!
    createdAt: String!
    updatedAt: String!
    url: String!
  }

  type Release {
    id: ID!
    tagName: String!
    name: String!
    body: String!
    draft: Boolean!
    isPrerelease: Boolean!
    author: User
    createdAt: String!
    url: String!
  }

  type Repository {
    id: ID!
    name: String!
    nameWithOwner: String!
    owner: User!
    description: String
    visibility: RepositoryVisibility!
    isPrivate: Boolean!
    defaultBranchRef: Ref
    stargazerCount: Int!
    forkCount: Int!
    watcherCount: Int!
    viewerHasStarred: Boolean!
    createdAt: String!
    updatedAt: String!
    stargazers(first: Int = 10, after: String): UserConnection!
    issues(first: Int = 10, after: String, states: [IssueState!]): IssueConnection!
    issue(number: Int!): Issue
    pullRequests(first: Int = 10, after: String, states: [PullRequestState!]): PullRequestConnection!
    pullRequest(number: Int!): PullRequest
    releases(first: Int = 10, after: String): ReleaseConnection!
    readme: Blob
    object(expression: String!): GitObject
  }

  type RepositoryConnection {
    nodes: [Repository!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type UserConnection {
    nodes: [User!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type IssueConnection {
    nodes: [Issue!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type IssueCommentConnection {
    nodes: [IssueComment!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type LabelConnection {
    nodes: [Label!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type PullRequestConnection {
    nodes: [PullRequest!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type PullRequestReviewConnection {
    nodes: [PullRequestReview!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type ReleaseConnection {
    nodes: [Release!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  union SearchResult = Repository | Issue | User

  type SearchResultConnection {
    nodes: [SearchResult!]!
    totalCount: Int!
    pageInfo: PageInfo!
  }

  type Query {
    """Pengguna yang sedang login (null bila anon)."""
    viewer: User
    """Pengguna berdasarkan username."""
    user(login: String!): User
    """Satu repo. Repo privat yang tidak boleh dibaca dijawab null."""
    repository(owner: String!, name: String!): Repository
    """Cari repo / issue / user. Repo privat yang tidak berhak tidak muncul."""
    search(type: SearchType = REPOSITORY, query: String!, first: Int = 10, after: String): SearchResultConnection!
  }

  input CreateIssueInput {
    owner: String!
    repository: String!
    title: String!
    body: String
    labels: [String!]
  }

  input AddIssueCommentInput {
    owner: String!
    repository: String!
    number: Int!
    body: String!
  }

  input CloseIssueInput {
    owner: String!
    repository: String!
    number: Int!
  }

  input StarInput {
    owner: String!
    repository: String!
  }

  type CreateIssuePayload {
    issue: Issue
  }

  type AddIssueCommentPayload {
    comment: IssueComment
  }

  type CloseIssuePayload {
    issue: Issue
  }

  type StarPayload {
    repository: Repository
    starred: Boolean!
  }

  type Mutation {
    """Buat issue baru (butuh login; siapa pun yang bisa membaca repo publik boleh, seperti REST)."""
    createIssue(input: CreateIssueInput!): CreateIssuePayload
    """Tambah komentar ke issue."""
    addIssueComment(input: AddIssueCommentInput!): AddIssueCommentPayload
    """Tutup issue (butuh peran Triage ke atas, seperti REST)."""
    closeIssue(input: CloseIssueInput!): CloseIssuePayload
    """Beri bintang ke repo."""
    addStar(input: StarInput!): StarPayload
    """Cabut bintang dari repo."""
    removeStar(input: StarInput!): StarPayload
  }
`;
