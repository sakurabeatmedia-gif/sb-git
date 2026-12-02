/**
 * SB Git — rute GraphQL API (Tim SB Git Lanjutan, ronde 6, P2-C).
 *
 *   POST /graphql — endpoint utama (JSON {query, variables, operationName}).
 *   GET  /graphql — ?query=... menjalankan query (seperti GitHub);
 *                   tanpa ?query= menyajikan explorer sederhana.
 *
 * Auth SAMA seperti REST: `Authorization: Bearer <JWT>` atau
 * `Authorization: Bearer <PAT sbgit_pat_...>`; tanpa token, query yang
 * butuh login dijawab null/error GraphQL dan repo privat tidak terlihat.
 * Introspeksi (`__schema`/`__type`) aktif — sengaja, supaya klien
 * GraphQL standar bisa menjelajahi skema.
 */
import type { FastifyInstance } from "fastify";
import { buildSchema, graphql, parse, validate, specifiedRules } from "graphql";
import { GQL_SDL } from "../graphql/schema";
import { rootValue, gqlContext } from "../graphql/resolvers";

export const gqlSchema = buildSchema(GQL_SDL);

/** Query contoh yang dimuat explorer. */
export const EXPLORER_SAMPLE_QUERY = `# SB Git GraphQL — contoh (isi token di bawah bila perlu login)
query {
  viewer {
    login
  }
  repository(owner: "octocat", name: "hello-world") {
    nameWithOwner
    description
    stargazerCount
    issues(first: 5) {
      totalCount
      nodes {
        number
        title
        state
        author {
          login
        }
      }
    }
  }
}
`;

/**
 * Explorer minimal (tanpa CDN/dependensi eksternal): textarea query +
 * token + tombol Run. Bukan GraphiQL penuh — GraphiQL bisa dipakai
 * dengan menunjuk endpoint ini (introspeksi aktif).
 */
export const EXPLORER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SB Git — GraphQL Explorer</title>
<style>
body{font-family:system-ui,sans-serif;margin:0 auto;max-width:960px;padding:16px;background:#0d1117;color:#e6edf3}
h1{font-size:20px} a{color:#58a6ff}
textarea,input,pre{width:100%;box-sizing:border-box;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px}
textarea{font-family:ui-monospace,monospace;font-size:13px;padding:8px;min-height:220px}
input{padding:8px;margin:6px 0;font-family:ui-monospace,monospace;font-size:13px}
pre{padding:12px;white-space:pre-wrap;word-break:break-word;min-height:120px}
button{background:#238636;color:#fff;border:0;border-radius:6px;padding:8px 18px;font-size:14px;cursor:pointer;margin:6px 0}
label{font-size:13px;color:#8b949e}
.row{display:flex;gap:12px}.row>div{flex:1}
</style>
</head>
<body>
<h1>SB Git &mdash; GraphQL Explorer</h1>
<p>Endpoint <code>POST /graphql</code> &middot; introspeksi aktif &middot; auth: <code>Authorization: Bearer &lt;JWT/PAT&gt;</code> &middot; skema lengkap: <a href="https://github.com/sakurabeatmedia-gif/sb-git/blob/main/docs/GraphQL.md">docs/GraphQL.md</a></p>
<div class="row"><div>
<label for="q">Query / Mutation</label>
<textarea id="q"></textarea>
</div><div>
<label for="v">Variables (JSON, opsional)</label>
<textarea id="v" style="min-height:80px">{}</textarea>
<label for="t">Bearer token (JWT/PAT, opsional &mdash; disimpan lokal di browser)</label>
<input id="t" type="text" placeholder="sbgit_pat_... atau JWT" autocomplete="off">
<button id="run">Run</button>
<span id="status"></span>
<label for="out">Result</label>
<pre id="out">{}</pre>
</div></div>
<script>
const SAMPLE = ${JSON.stringify(EXPLORER_SAMPLE_QUERY)};
document.getElementById('q').value = SAMPLE;
try { document.getElementById('t').value = localStorage.getItem('sbgit-gql-token') || ''; } catch (e) {}
document.getElementById('run').onclick = async () => {
  const status = document.getElementById('status');
  const out = document.getElementById('out');
  status.textContent = 'running...';
  let variables = {};
  try { variables = JSON.parse(document.getElementById('v').value || '{}'); }
  catch (e) { out.textContent = 'Variables bukan JSON valid: ' + e.message; status.textContent = ''; return; }
  const token = document.getElementById('t').value.trim();
  try { localStorage.setItem('sbgit-gql-token', token); } catch (e) {}
  try {
    const res = await fetch('/graphql', {
      method: 'POST',
      headers: Object.assign({'Content-Type': 'application/json'}, token ? {'Authorization': 'Bearer ' + token} : {}),
      body: JSON.stringify({ query: document.getElementById('q').value, variables }),
    });
    const json = await res.json();
    out.textContent = JSON.stringify(json, null, 2);
    status.textContent = 'HTTP ' + res.status;
  } catch (e) {
    out.textContent = 'fetch gagal: ' + e.message;
    status.textContent = '';
  }
};
</script>
</body>
</html>
`;

export function registerGraphqlRoutes(app: FastifyInstance): void {
  app.post("/graphql", async (req, reply) => {
    const body = (req.body || {}) as { query?: string; variables?: Record<string, unknown>; operationName?: string };
    if (!body.query || typeof body.query !== "string") {
      return reply.code(400).send({ errors: [{ message: "GraphQL query is required (JSON body {query, variables?, operationName?})" }] });
    }
    const ctx = await gqlContext(req);
    const result = await graphql({
      schema: gqlSchema,
      source: body.query,
      rootValue,
      contextValue: ctx,
      variableValues: body.variables || undefined,
      operationName: body.operationName || undefined,
    });
    // Konvensi GraphQL: selalu HTTP 200 bila query bisa dieksekusi,
    // error per-field ada di `errors` (kecuali error sintaks/validasi
    // yang tetap 200 di sini, seperti GitHub — klien membaca `errors`).
    return reply.send(result);
  });

  app.get("/graphql", async (req, reply) => {
    const q = req.query as { query?: string; variables?: string; operationName?: string };
    if (!q.query) {
      return reply.type("text/html; charset=utf-8").send(EXPLORER_HTML);
    }
    let variables: Record<string, unknown> | undefined;
    if (q.variables) {
      try {
        variables = JSON.parse(q.variables) as Record<string, unknown>;
      } catch {
        return reply.code(400).send({ errors: [{ message: "variables is not valid JSON" }] });
      }
    }
    const ctx = await gqlContext(req);
    const result = await graphql({
      schema: gqlSchema,
      source: q.query,
      rootValue,
      contextValue: ctx,
      variableValues: variables,
      operationName: q.operationName || undefined,
    });
    return reply.send(result);
  });
}

/** Dipakai tes murni (tanpa DB): validasi dokumen terhadap skema. */
export function validateGql(source: string): string[] {
  let ast;
  try {
    ast = parse(source);
  } catch (err) {
    return [`parse: ${(err as Error).message}`];
  }
  return validate(gqlSchema, ast, specifiedRules).map((e) => e.message);
}
