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

export const PART_SUFFIX = '.getdrive-part';

async function parentDir(root: FileSystemDirectoryHandle, relPath: string): Promise<FileSystemDirectoryHandle> {
  let dir = root;
  for (const p of relPath.split('/').filter(Boolean).slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  return dir;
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
  signal?: AbortSignal,
): Promise<{ bytes: number; secs: number }> {
  const t0 = performance.now();
  const file = await (await (await stagingDir()).getFileHandle(name)).getFile();
  // Write under a temporary name and rename at the end: the real name only ever appears on a
  // complete file, even if the drive is unplugged or the PC dies mid-copy.
  const finalName = relPath.split('/').pop()!;
  const partHandle = await destFileHandle(dest, `${relPath}${PART_SUFFIX}`);
  const out = await partHandle.createWritable();
  const CHUNK = 16 * 1024 * 1024;
  try {
    for (let off = 0; off < file.size; off += CHUNK) {
      if (signal?.aborted) throw new DOMException('Copy cancelled', 'AbortError');
      const chunk = new Uint8Array(await file.slice(off, Math.min(file.size, off + CHUNK)).arrayBuffer());
      await out.write(chunk);
      onProgress?.(Math.min(file.size, off + CHUNK), file.size);
    }
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
  const dir = await parentDir(dest, relPath);
  await dir.removeEntry(finalName).catch(() => {}); // replace an older/incomplete copy
  await (partHandle as FileSystemFileHandle & { move(name: string): Promise<void> }).move(finalName);
  return { bytes: file.size, secs: (performance.now() - t0) / 1000 };
}

/** Size of relPath inside root, or -1 if it doesn't exist. */
export async function destFileSize(root: FileSystemDirectoryHandle, relPath: string): Promise<number> {
  try {
    const parts = relPath.split('/').filter(Boolean);
    let dir = root;
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
    return (await (await dir.getFileHandle(parts[parts.length - 1])).getFile()).size;
  } catch {
    return -1;
  }
}

export async function stagedFileSize(name: string): Promise<number> {
  try {
    return (await (await (await stagingDir()).getFileHandle(name)).getFile()).size;
  } catch {
    return -1;
  }
}
