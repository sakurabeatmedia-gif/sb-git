/**
 * SB Git — dashboard/tests/folderDrop.test.ts (Tim SB Git Lanjutan, ronde 6, F-1)
 *
 * Helper upload folder di dashboard/src/lib/folderDrop.ts: traversi
 * drag-and-drop folder (webkitGetAsEntry, rekursif), strip nama folder
 * teratas, dan validasi path relatif.
 *
 * Dijalankan:  cd dashboard && node tests/folderDrop.test.ts
 * (Node 24: type-stripping bawaan; keluar 0 bila semua PASS, 1 bila gagal).
 * TANPA browser: FileSystemEntry/DataTransfer dipalsukan.
 *
 * Yang diuji:
 *   1. traverseEntry: folder `myproj` berisi src/app.js, src/util.js,
 *      assets/img.png, docs/readme.md -> path relatif tanpa `myproj/`.
 *   2. readEntries bertahap (Chrome boleh mengembalikan sebagian) tetap
 *      terkumpul semua.
 *   3. stripTopFolder + isValidRelPath.
 *   4. filesFromDrop: DataTransfer berisi entry folder -> hasil sama;
 *      fallback tanpa webkitGetAsEntry -> file datar per nama.
 */
import { filesFromDrop, isValidRelPath, stripTopFolder, traverseEntry } from "../src/lib/folderDrop.ts";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function fakeFileEntry(fullPath: string, content: string): FileSystemFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name: fullPath.split("/").pop()!,
    fullPath,
    file: (ok: (f: File) => void) => ok(new File([content], fullPath.split("/").pop()!)),
  } as unknown as FileSystemFileEntry;
}

function fakeDirEntry(
  name: string,
  fullPath: string,
  children: FileSystemEntry[],
  chunk = 0,
): FileSystemDirectoryEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath,
    createReader: () => {
      // Tiap reader baru mulai dari 0 (seperti Chrome).
      let rcalls = 0;
      return {
        readEntries: (ok: (e: FileSystemEntry[]) => void) => {
          // chunk > 0: kembalikan `chunk` entri per panggilan (ala Chrome).
          if (chunk > 0) {
            const slice = children.slice(rcalls * chunk, (rcalls + 1) * chunk);
            rcalls++;
            ok(slice);
          } else {
            ok(rcalls++ === 0 ? children : []);
          }
        },
      };
    },
  } as unknown as FileSystemDirectoryEntry;
}

const tree = fakeDirEntry("myproj", "/myproj", [
  fakeDirEntry("src", "/myproj/src", [
    fakeFileEntry("/myproj/src/app.js", "console.log('app');\n"),
    fakeFileEntry("/myproj/src/util.js", "export const util = 1;\n"),
  ]),
  fakeDirEntry("assets", "/myproj/assets", [
    fakeFileEntry("/myproj/assets/img.png", "PNGDATA"),
  ]),
  fakeDirEntry("docs", "/myproj/docs", [
    fakeFileEntry("/myproj/docs/readme.md", "# Readme\n"),
  ]),
]);

const got = await traverseEntry(tree, "myproj");
const rels = got.map((g) => g.relPath).sort();
check(
  "traverse: 4 file, path relatif tanpa nama folder teratas",
  JSON.stringify(rels) === JSON.stringify(["assets/img.png", "docs/readme.md", "src/app.js", "src/util.js"]),
  JSON.stringify(rels),
);
check(
  "traverse: isi file terbawa",
  got.find((g) => g.relPath === "src/app.js")?.file.size === 20,
  String(got.find((g) => g.relPath === "src/app.js")?.file.size),
);

// readEntries bertahap: 2 entri per panggilan.
const chunked = fakeDirEntry("big", "/big", [
  fakeFileEntry("/big/a.txt", "a"),
  fakeFileEntry("/big/b.txt", "b"),
  fakeFileEntry("/big/c.txt", "c"),
  fakeFileEntry("/big/d.txt", "d"),
  fakeFileEntry("/big/e.txt", "e"),
], 2);
const gotChunked = await traverseEntry(chunked, "big");
check("traverse: readEntries bertahap terkumpul semua (5)", gotChunked.length === 5, String(gotChunked.length));

// File tunggal yang di-drop: nama folder TIDAK di-strip (bukan folder).
const single = await traverseEntry(fakeFileEntry("/loose.txt", "x"), null);
check("traverse: file tunggal -> loose.txt", single[0]?.relPath === "loose.txt", single[0]?.relPath);

check("stripTopFolder: myproj/src/app.js", stripTopFolder("myproj/src/app.js") === "src/app.js");
check("stripTopFolder: file di root folder", stripTopFolder("myproj/readme.md") === "readme.md");
check("stripTopFolder: tanpa slash tetap", stripTopFolder("readme.md") === "readme.md");
check("isValidRelPath: src/app.js", isValidRelPath("src/app.js"));
check("isValidRelPath: tolak ../x", !isValidRelPath("../x"));
check("isValidRelPath: tolak /absolut", !isValidRelPath("/x"));
check("isValidRelPath: tolak src//x", !isValidRelPath("src//x"));

// filesFromDrop dengan entry folder.
const dtFolder = {
  items: [{ kind: "file", type: "", webkitGetAsEntry: () => tree, getAsFile: () => null }],
  files: [],
} as unknown as DataTransfer;
const dropped = await filesFromDrop(dtFolder);
check(
  "filesFromDrop: folder -> 4 file ber-path relatif",
  dropped.map((d) => d.relPath).sort().join(",") === "assets/img.png,docs/readme.md,src/app.js,src/util.js",
  dropped.map((d) => d.relPath).join(","),
);

// filesFromDrop fallback: tanpa webkitGetAsEntry.
const f1 = new File(["a"], "a.txt");
const f2 = new File(["b"], "b.txt");
const dtFlat = {
  items: [{ kind: "file", type: "", webkitGetAsEntry: undefined, getAsFile: () => f1 }],
  files: [f1, f2],
} as unknown as DataTransfer;
const flat = await filesFromDrop(dtFlat);
check(
  "filesFromDrop: fallback datar -> a.txt, b.txt",
  flat.map((d) => d.relPath).join(",") === "a.txt,b.txt",
  flat.map((d) => d.relPath).join(","),
);

if (failures) {
  console.log(`${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("ALL PASS");
