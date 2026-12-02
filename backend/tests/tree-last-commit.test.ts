/**
 * SB Git — tests/tree-last-commit.test.ts (Tim SB Git Lanjutan, ronde 5)
 *
 * Helper halaman repo gaya GitHub di backend/src/git.ts:
 * listTreeWithLastCommits, listTreeRecursive, detectLicense.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<64-hex-dummy> npx tsx tests/tree-last-commit.test.ts
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres: repo git sungguhan dibuat di direktori sementara
 * (git init --bare + work clone, 3 commit oleh 2 author), lalu dibersihkan.
 *
 * Yang diuji:
 *   1. listTree root: tiap entri membawa last_commit (pesan + author
 *      + tanggal) dari commit terakhir yang menyentuhnya.
 *   2. Entri direktori (src/) mendapat commit terbaru dari file di
 *      bawahnya, bukan commit pertama.
 *   3. listTreeWithLastCommits di subdirektori (path=src) benar.
 *   4. listTreeRecursive: semua blob, path lengkap (untuk "Go to file").
 *   5. detectLicense: LICENSE berisi teks MIT -> "MIT"; tanpa LICENSE -> null.
 *   6. Repo dengan 1 commit: semua entri menunjuk commit itu.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  detectLicense,
  headSha,
  listTreeRecursive,
  listTreeWithLastCommits,
} from "../src/git";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sbgit-r5-tree-"));
  try {
    const bare = path.join(tmp, "repo.git");
    const work = path.join(tmp, "work");
    git(tmp, ["init", "--bare", bare]);
    git(tmp, ["clone", bare, work]);
    git(work, ["config", "user.name", "Alice"]);
    git(work, ["config", "user.email", "alice@example.test"]);
    fs.mkdirSync(path.join(work, "src"));
    fs.mkdirSync(path.join(work, "docs"));
    fs.writeFileSync(path.join(work, "README.md"), "# demo\n");
    fs.writeFileSync(path.join(work, "src", "index.js"), "console.log(1);\n");
    fs.writeFileSync(path.join(work, "src", "util.js"), "module.exports = {};\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "Initial commit"], { GIT_AUTHOR_DATE: "2026-01-01T10:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T10:00:00Z" });
    // Commit 2 oleh Bob: ubah src/index.js + tambah docs/guide.md.
    fs.writeFileSync(path.join(work, "src", "index.js"), "console.log(2);\n");
    fs.writeFileSync(path.join(work, "docs", "guide.md"), "# guide\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "Update index and add guide", "--author=Bob <bob@example.test>"], { GIT_AUTHOR_DATE: "2026-01-02T10:00:00Z", GIT_COMMITTER_DATE: "2026-01-02T10:00:00Z" });
    // Commit 3 oleh Alice: tambah LICENSE MIT.
    fs.writeFileSync(path.join(work, "LICENSE"), "MIT License\n\nCopyright (c) 2026 Alice\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "Add MIT license"], { GIT_AUTHOR_DATE: "2026-01-03T10:00:00Z", GIT_COMMITTER_DATE: "2026-01-03T10:00:00Z" });
    git(work, ["push", "origin", "HEAD:main"]);

    const sha = await headSha(bare);
    check("headSha ada", !!sha);

    const root = await listTreeWithLastCommits(bare, sha!, "");
    const byName = new Map(root.map((e) => [e.name, e]));
    check("root punya 4 entri", root.length === 4, `dapat ${root.length}`);
    check("README.md -> Initial commit / Alice", byName.get("README.md")?.last_commit?.message === "Initial commit" && byName.get("README.md")?.last_commit?.author_name === "Alice");
    check("src/index.js bukan di root (ada di subdir)", !byName.has("index.js"));
    const srcDir = byName.get("src");
    check("dir src/ -> commit terbaru Bob (Update index…)", srcDir?.last_commit?.message === "Update index and add guide" && srcDir?.last_commit?.author_name === "Bob", JSON.stringify(srcDir?.last_commit));
    check("LICENSE -> Add MIT license / Alice", byName.get("LICENSE")?.last_commit?.message === "Add MIT license");
    check("last_commit punya tanggal ISO", !!byName.get("README.md")?.last_commit?.date.startsWith("2026-01-01"));

    const srcEntries = await listTreeWithLastCommits(bare, sha!, "src");
    const srcByName = new Map(srcEntries.map((e) => [e.name, e]));
    check("src/index.js -> Bob", srcByName.get("index.js")?.last_commit?.author_name === "Bob");
    check("src/util.js -> Alice / Initial commit", srcByName.get("util.js")?.last_commit?.author_name === "Alice" && srcByName.get("util.js")?.last_commit?.message === "Initial commit");

    const all = await listTreeRecursive(bare, sha!);
    const paths = all.map((e) => e.path).sort();
    check("recursive memuat semua blob", ["LICENSE", "README.md", "docs/guide.md", "src/index.js", "src/util.js"].every((p) => paths.includes(p)), paths.join(","));

    check("detectLicense -> MIT", (await detectLicense(bare, sha!)) === "MIT");

    // Repo 1 commit: semua entri menunjuk commit itu.
    const bare2 = path.join(tmp, "repo2.git");
    const work2 = path.join(tmp, "work2");
    git(tmp, ["init", "--bare", bare2]);
    git(tmp, ["clone", bare2, work2]);
    git(work2, ["config", "user.name", "Solo"]);
    git(work2, ["config", "user.email", "solo@example.test"]);
    fs.writeFileSync(path.join(work2, "only.txt"), "x\n");
    git(work2, ["add", "."]);
    git(work2, ["commit", "-m", "Only commit"]);
    git(work2, ["push", "origin", "HEAD:main"]);
    const sha2 = await headSha(bare2);
    const only = await listTreeWithLastCommits(bare2, sha2!, "");
    check("repo 1 commit: entri -> Only commit", only.length === 1 && only[0].last_commit?.message === "Only commit", JSON.stringify(only));
    check("detectLicense tanpa LICENSE -> null", (await detectLicense(bare2, sha2!)) === null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((e) => {
    console.error("ERROR:", e);
    process.exit(1);
  });
