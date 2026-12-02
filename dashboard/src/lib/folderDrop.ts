/**
 * Helper upload folder (ronde 6, F-1) — dipakai UploadFiles.tsx.
 * Dipisah dari komponen supaya traversi drag-and-drop bisa diuji unit
 * di Node dengan FileSystemEntry palsu (lihat dashboard/tests/ di bawah
 * — dijalankan lewat tsx; tidak butuh browser).
 */

/** Path relatif dinyatakan tidak valid bila ada segmen kosong / `.` / `..`. */
export function isValidRelPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\0')) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** `webkitRelativePath` folder `myproj/src/app.js` -> `src/app.js` (nama folder teratas dibuang, ala GitHub). */
export function stripTopFolder(rel: string): string {
  const i = rel.indexOf('/');
  return i < 0 ? rel : rel.slice(i + 1);
}

/** Traversi satu FileSystemEntry hasil drag-and-drop (rekursif untuk folder). */
export async function traverseEntry(
  entry: FileSystemEntry,
  stripFirst: string | null,
): Promise<Array<{ file: File; relPath: string }>> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    let rel = entry.fullPath.replace(/^\//, '');
    if (stripFirst && rel.startsWith(`${stripFirst}/`)) rel = rel.slice(stripFirst.length + 1);
    return [{ file, relPath: rel }];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const children: FileSystemEntry[] = [];
  let batch: FileSystemEntry[];
  do {
    batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    children.push(...batch);
  } while (batch.length > 0);
  const out: Array<{ file: File; relPath: string }> = [];
  for (const child of children) out.push(...(await traverseEntry(child, stripFirst)));
  return out;
}

/** Kumpulkan file dari drag-and-drop; folder ditraversi, file datar tetap jalan. */
export async function filesFromDrop(dt: DataTransfer): Promise<Array<{ file: File; relPath: string }>> {
  const items = Array.from(dt.items || []);
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length) {
    const out: Array<{ file: File; relPath: string }> = [];
    for (const entry of entries) {
      // Nama folder teratas yang di-drop tidak masuk ke path repo (ala GitHub).
      const stripFirst = entry.isDirectory ? entry.name : null;
      out.push(...(await traverseEntry(entry, stripFirst)));
    }
    return out;
  }
  // Fallback: browser tanpa webkitGetAsEntry — hanya file datar.
  return Array.from(dt.files).map((f) => ({ file: f, relPath: f.name }));
}
