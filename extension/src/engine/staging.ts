// Staging area = the browser's private file system (OPFS) on the computer's own drive.
// Files are downloaded here with in-place, crash-safe writes, then copied in one sequential
// pass to the user's chosen folder (e.g. an external HDD) and deleted from staging.
import type { Sink } from './segmented';

const STAGING_DIR = 'staging';

export async function stagingDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(STAGING_DIR, { create: true });
}

/** Worker-only: SyncAccessHandle exists only in dedicated workers. */
export async function openStagingSink(name: string, opts: { truncate: boolean }): Promise<Sink & { close(): void; size(): number }> {
  const dir = await stagingDir();
  const fh = await dir.getFileHandle(name, { create: true });
  const h = await fh.createSyncAccessHandle();
  if (opts.truncate) h.truncate(0);
  return {
    write(buf, pos) {
      let off = 0;
      while (off < buf.byteLength) off += h.write(buf.subarray(off), { at: pos + off });
    },
    flush() { h.flush(); },
    close() { h.close(); },
    size() { return h.getSize(); },
  };
}

export async function deleteStaging(name: string): Promise<void> {
  const dir = await stagingDir();
  await dir.removeEntry(name).catch(() => {});
}

export async function listStaging(): Promise<{ name: string; size: number }[]> {
  const dir = await stagingDir();
  const out: { name: string; size: number }[] = [];
  // @ts-expect-error — async iteration of directory handles is not in all TS DOM libs yet
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'file') out.push({ name, size: (await handle.getFile()).size });
  }
  return out;
}

/** Creates (if needed) the nested folders of relPath under root and returns the file handle. */
export async function destFileHandle(root: FileSystemDirectoryHandle, relPath: string): Promise<FileSystemFileHandle> {
  const parts = relPath.split('/').filter(Boolean);
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  return dir.getFileHandle(parts[parts.length - 1], { create: true });
}

export async function ensureDestFolders(root: FileSystemDirectoryHandle, folders: string[]): Promise<void> {
  for (const f of folders) {
    let dir = root;
    for (const p of f.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(p, { create: true });
  }
}

/**
 * Copies a finished staged file to the destination in one sequential pass.
 * The destination file only appears (atomically) when the copy completes, so a crash or an
 * unplugged drive never leaves a half-written file with the final name.
 */
export async function copyStagedToDest(
  name: string,
  dest: FileSystemDirectoryHandle,
  relPath: string,
  onProgress?: (copied: number, total: number) => void,
): Promise<{ bytes: number; secs: number }> {
  const t0 = performance.now();
  const file = await (await (await stagingDir()).getFileHandle(name)).getFile();
  const out = await (await destFileHandle(dest, relPath)).createWritable();
  const CHUNK = 16 * 1024 * 1024;
  try {
    for (let off = 0; off < file.size; off += CHUNK) {
      const chunk = new Uint8Array(await file.slice(off, Math.min(file.size, off + CHUNK)).arrayBuffer());
      await out.write(chunk);
      onProgress?.(Math.min(file.size, off + CHUNK), file.size);
    }
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  return { bytes: file.size, secs: (performance.now() - t0) / 1000 };
}
