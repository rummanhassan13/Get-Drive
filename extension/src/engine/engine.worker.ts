// Engine worker: owns all heavy I/O (network → OPFS staging → destination drive).
// Talks to the dashboard page with a tiny request/response protocol (see engineClient.ts).
import { bytesDone, downloadSegmented, type Segment } from './segmented';
import { copyStagedToDest, deleteStaging, listStaging, openStagingSink, stagedFileSize, stagingDir } from './staging';

type Req = { id: number; cmd: string; args: any };
const MB = 1024 * 1024;

const post = (msg: unknown) => (self as unknown as Worker).postMessage(msg);
const event = (id: number, data: Record<string, unknown>) => post({ type: 'event', id, ...data });

// Page answers URL-refresh requests (expired/rejected direct links).
let refreshSeq = 0;
const refreshWaiters = new Map<number, (url: string) => void>();
function requestFreshUrl(id: number): Promise<string> {
  const rid = ++refreshSeq;
  return new Promise(resolve => {
    refreshWaiters.set(rid, resolve);
    event(id, { kind: 'refresh-url', rid });
  });
}

const aborts = new Map<string, AbortController>();
// Crash test keeps both files open on purpose, like a real download in progress.
let crashTestWriter: FileSystemWritableFileStream | null = null;
let crashTestSink: { close(): void } | null = null;

const commands: Record<string, (args: any, id: number) => Promise<unknown>> = {
  /** Download into staging. With `seconds`, stops after that long (speed test). */
  async download(args: { key: string; url: string; size: number; connections: number; segments?: Segment[]; seconds?: number }, id) {
    const ctrl = new AbortController();
    aborts.set(args.key, ctrl);
    const sink = await openStagingSink(args.key, { truncate: !args.segments });
    const timer = args.seconds ? setTimeout(() => ctrl.abort(), args.seconds * 1000) : undefined;
    const t0 = performance.now();
    let currentUrl = args.url;
    try {
      const stats = await downloadSegmented({
        size: args.size,
        connections: args.connections,
        segments: args.segments,
        sink,
        signal: ctrl.signal,
        getUrl: async refresh => {
          // Keep the old URL if the page couldn't get a new one; the engine backs off and retries.
          if (refresh) currentUrl = (await requestFreshUrl(id)) || currentUrl;
          return currentUrl;
        },
        onCheckpoint: segs => event(id, { kind: 'checkpoint', segments: segs }),
        onProgress: done => event(id, { kind: 'progress', done, size: args.size, secs: (performance.now() - t0) / 1000 }),
      });
      const secs = (performance.now() - t0) / 1000;
      const done = bytesDone(stats.segments);
      return { ...stats, secs, bytesPerSec: (done - bytesDone(args.segments ?? [])) / secs, done, aborted: ctrl.signal.aborted };
    } finally {
      clearTimeout(timer);
      sink.close();
      aborts.delete(args.key);
    }
  },

  async cancel(args: { key: string }) {
    aborts.get(args.key)?.abort();
    return true;
  },

  async copyToDest(args: { key: string; dest: FileSystemDirectoryHandle; relPath: string; deleteAfter?: boolean }, id) {
    const ctrl = new AbortController();
    aborts.set(`copy:${args.key}`, ctrl);
    try {
      const r = await copyStagedToDest(args.key, args.dest, args.relPath,
        (copied, total) => event(id, { kind: 'copy-progress', copied, total }), ctrl.signal);
      if (args.deleteAfter) await deleteStaging(args.key);
      return { ...r, bytesPerSec: r.bytes / r.secs };
    } finally {
      aborts.delete(`copy:${args.key}`);
    }
  },

  async stagedSize(args: { key: string }) {
    return stagedFileSize(args.key);
  },

  async freeBytes() {
    const est = await navigator.storage.estimate();
    return Math.max(0, (est.quota ?? 0) - (est.usage ?? 0));
  },

  async deleteStaging(args: { key: string }) {
    await deleteStaging(args.key);
    return true;
  },

  async stagingInfo() {
    const est = await navigator.storage.estimate();
    return { files: await listStaging(), quota: est.quota ?? 0, usage: est.usage ?? 0 };
  },

  /** Disk test: write `sizeMB` to staging, then copy it to the destination and time both. */
  async diskTest(args: { sizeMB: number; dest: FileSystemDirectoryHandle }, id) {
    const key = 'get-drive-disk-test.bin';
    const sink = await openStagingSink(key, { truncate: true });
    const block = new Uint8Array(8 * MB);
    crypto.getRandomValues(block.subarray(0, 65536));
    for (let i = 65536; i < block.length; i += 65536) block.copyWithin(i, 0, 65536);
    let t = performance.now();
    for (let off = 0; off < args.sizeMB * MB; off += block.length) {
      sink.write(block, off);
      if (off % (256 * MB) === 0) event(id, { kind: 'progress', phase: 'staging', done: off, size: args.sizeMB * MB });
    }
    sink.flush();
    sink.close();
    const stagingBytesPerSec = (args.sizeMB * MB) / ((performance.now() - t) / 1000);
    t = performance.now();
    const copy = await copyStagedToDest(key, args.dest, key, (c, total) => event(id, { kind: 'progress', phase: 'copy', done: c, size: total }));
    await deleteStaging(key);
    await args.dest.removeEntry(key).catch(() => {});
    return { stagingBytesPerSec, destBytesPerSec: copy.bytes / copy.secs };
  },

  /**
   * Crash test, step 1: write `sizeMB` both ways and leave them "in progress":
   *  - straight into the destination folder with a writable stream (never closed), and
   *  - into staging with in-place writes + flush.
   * The user then force-quits Chrome; step 2 (crashTestCheck) shows what survived.
   */
  async crashTestStart(args: { sizeMB: number; dest: FileSystemDirectoryHandle }) {
    const block = new Uint8Array(8 * MB).fill(0x5a);
    const sink = await openStagingSink('get-drive-crash-test.bin', { truncate: true });
    for (let off = 0; off < args.sizeMB * MB; off += block.length) sink.write(block, off);
    sink.flush(); // what a download checkpoint does — but the handle stays open
    crashTestSink = sink;
    const fh = await args.dest.getFileHandle('get-drive-crash-test.bin', { create: true });
    crashTestWriter = await fh.createWritable();
    for (let off = 0; off < args.sizeMB * MB; off += block.length) await crashTestWriter.write(block);
    return { writtenMB: args.sizeMB };
  },

  async crashTestCheck(args: { dest: FileSystemDirectoryHandle }) {
    let destBytes: number | null = null;
    let leftoverTemp = false;
    try { destBytes = (await (await args.dest.getFileHandle('get-drive-crash-test.bin')).getFile()).size; } catch { /* missing */ }
    // @ts-expect-error — async iteration of directory handles
    for await (const [name] of args.dest.entries()) if (String(name).startsWith('get-drive-crash-test.bin.')) leftoverTemp = true;
    let stagingBytes: number | null = null;
    try { stagingBytes = (await (await (await stagingDir()).getFileHandle('get-drive-crash-test.bin')).getFile()).size; } catch { /* missing */ }
    return { destBytes, stagingBytes, leftoverTemp };
  },

  async crashTestCleanup(args: { dest: FileSystemDirectoryHandle }) {
    await crashTestWriter?.abort().catch(() => {});
    crashTestWriter = null;
    crashTestSink?.close();
    crashTestSink = null;
    await args.dest.removeEntry('get-drive-crash-test.bin').catch(() => {});
    await deleteStaging('get-drive-crash-test.bin');
    return true;
  },
};

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  if (msg.type === 'refresh-url-reply') {
    refreshWaiters.get(msg.rid)?.(msg.url);
    refreshWaiters.delete(msg.rid);
    return;
  }
  const { id, cmd, args } = msg as Req;
  try {
    const fn = commands[cmd];
    if (!fn) throw new Error(`Unknown command ${cmd}`);
    post({ type: 'result', id, ok: true, result: await fn(args, id) });
  } catch (err) {
    post({ type: 'result', id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
