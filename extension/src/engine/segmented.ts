// Segmented, resumable HTTP downloader — the core of Get-Drive.
//
// Proven in bench/ (see bench/README.md):
//  - Dynamic splitting: start with one byte range per connection; when a connection finishes
//    it takes over the back half of the largest remaining range. Few requests, no slow tail.
//  - Every byte is written at its exact offset as it arrives, so a dropped connection resumes
//    from the last byte written; nothing is downloaded twice.
//  - Checkpoint = snapshot segments -> flush sink -> persist snapshot. The saved state never
//    claims bytes that are not durably on disk.
//
// The sink must write in place (OPFS SyncAccessHandle); see bench/README.md for why a
// FileSystemWritableFileStream is not crash-safe.

export interface Segment { start: number; pos: number; end: number } // end exclusive

export interface Sink {
  write(buf: Uint8Array, pos: number): void | Promise<void>;
  flush(): void | Promise<void>;
}

export interface DownloadOptions {
  /** Returns a usable direct URL. `refresh` = the previous one was rejected or expired. */
  getUrl: (refresh: boolean) => Promise<string>;
  size: number;
  connections: number;
  sink: Sink;
  /** Saved segments from an earlier, interrupted run. */
  segments?: Segment[];
  signal?: AbortSignal;
  onCheckpoint?: (segments: Segment[]) => void | Promise<void>;
  onProgress?: (bytesDone: number) => void;
  checkpointMs?: number;
  blockSize?: number;
  minSplit?: number;
  maxRetriesWithoutProgress?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** True while the computer has no network. Failures while offline don't count as attempts. */
  isOffline?: () => boolean;
  /** Resolves when the network is back. */
  waitForOnline?: () => Promise<void>;
}

export interface DownloadStats {
  requests: number;
  retries: number;
  urlRefreshes: number;
  bytesWritten: number;
  segments: Segment[];
  completed: boolean;
}

export class DownloadError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

const ALIGN = 64 * 1024;
const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const defaultIsOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const defaultWaitForOnline = () => new Promise<void>(resolve => {
  if (typeof addEventListener !== 'function') return resolve();
  const done = () => { clearInterval(poll); removeEventListener('online', done); resolve(); };
  addEventListener('online', done);
  const poll = setInterval(() => { if (!defaultIsOffline()) done(); }, 5000);
});
const abortPromise = (signal?: AbortSignal) => new Promise<void>(resolve => {
  if (!signal) return;
  if (signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

export function initialSegments(size: number, connections: number): Segment[] {
  if (size <= 0) return [];
  const step = Math.max(ALIGN, Math.ceil(size / connections / ALIGN) * ALIGN);
  const out: Segment[] = [];
  for (let s = 0; s < size; s += step) out.push({ start: s, pos: s, end: Math.min(size, s + step) });
  return out;
}

export function bytesDone(segments: Segment[]): number {
  return segments.reduce((n, s) => n + (s.pos - s.start), 0);
}

export async function downloadSegmented(opts: DownloadOptions): Promise<DownloadStats> {
  const {
    size, sink, signal, onCheckpoint, onProgress,
    checkpointMs = 500, blockSize = 1024 * 1024, minSplit = 4 * 1024 * 1024,
    maxRetriesWithoutProgress = 8, fetchImpl = fetch, sleep = defaultSleep,
    isOffline = defaultIsOffline, waitForOnline = defaultWaitForOnline,
  } = opts;
  const connections = Math.max(1, opts.connections);
  const segments: Segment[] = opts.segments?.map(s => ({ ...s })) ?? initialSegments(size, connections);
  const stats: DownloadStats = { requests: 0, retries: 0, urlRefreshes: 0, bytesWritten: 0, segments, completed: false };

  let url = await opts.getUrl(false);
  let urlGeneration = 0;
  let refreshing: Promise<void> | null = null;
  const refreshUrl = async (seenGeneration: number) => {
    // Several connections may fail at once on an expired link — refresh only once.
    if (seenGeneration !== urlGeneration) return;
    refreshing ??= (async () => {
      url = await opts.getUrl(true);
      urlGeneration++;
      stats.urlRefreshes++;
    })().finally(() => { refreshing = null; });
    await refreshing;
  };

  let fatal: Error | null = null;
  const pending = segments.filter(s => s.pos < s.end);
  const active = new Set<Segment>();
  const inflight = new Set<AbortController>();
  const onAbort = () => inflight.forEach(c => c.abort());
  signal?.addEventListener('abort', onAbort);

  const checkpoint = async () => {
    const snapshot = segments.map(s => ({ ...s }));
    await sink.flush();
    await onCheckpoint?.(snapshot);
    onProgress?.(bytesDone(snapshot));
  };
  let ticking = true;
  const ticker = (async () => {
    while (ticking) {
      await sleep(checkpointMs);
      if (ticking) await checkpoint();
    }
  })();

  function steal(): Segment | null {
    let best: Segment | null = null;
    for (const s of active) if (!best || s.end - s.pos > best.end - best.pos) best = s;
    if (!best || best.end - best.pos < 2 * minSplit) return null;
    const mid = best.pos + Math.floor((best.end - best.pos) / 2 / ALIGN) * ALIGN;
    const fresh = { start: mid, pos: mid, end: best.end };
    best.end = mid; // the running connection stops at the new end
    segments.push(fresh);
    return fresh;
  }

  async function runSegment(seg: Segment) {
    let failures = 0;
    while (seg.pos < seg.end && !signal?.aborted && !fatal) {
      const buf = new Uint8Array(blockSize);
      let fill = 0;
      let bufPos = seg.pos;
      const startPos = seg.pos;
      const flushBuf = async () => {
        if (!fill) return;
        await sink.write(buf.subarray(0, fill), bufPos);
        stats.bytesWritten += fill;
        bufPos += fill;
        seg.pos = bufPos;
        fill = 0;
      };
      const ctrl = new AbortController();
      inflight.add(ctrl);
      const generation = urlGeneration;
      try {
        stats.requests++;
        const res = await fetchImpl(url, {
          headers: { Range: `bytes=${seg.pos}-` },
          credentials: 'include',
          cache: 'no-store',
          signal: ctrl.signal,
        });
        if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
          res.body?.cancel().catch(() => {});
          await refreshUrl(generation);
          throw new DownloadError(`HTTP ${res.status}`, res.status);
        }
        if (res.status === 429 || res.status >= 500) {
          res.body?.cancel().catch(() => {});
          const retryAfter = Number(res.headers.get('Retry-After'));
          if (retryAfter > 0) await sleep(Math.min(retryAfter, 300) * 1000);
          throw new DownloadError(`HTTP ${res.status}`, res.status);
        }
        if (res.status === 200 && seg.pos > 0) {
          res.body?.cancel().catch(() => {});
          fatal = new DownloadError('Server ignored the byte-range request; cannot resume or split this file', 200);
          return;
        }
        if (res.status !== 206 && res.status !== 200) throw new DownloadError(`HTTP ${res.status}`, res.status);
        const type = res.headers.get('Content-Type') || '';
        if (type.startsWith('text/html')) {
          // A login / quota / warning page instead of the file.
          res.body?.cancel().catch(() => {});
          await refreshUrl(generation);
          throw new DownloadError('Got a web page instead of file data', res.status);
        }
        const reader = res.body!.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const room = seg.end - (bufPos + fill); // seg.end shrinks when another connection steals
          const v = value.byteLength > room ? value.subarray(0, Math.max(0, room)) : value;
          let off = 0;
          while (off < v.byteLength) {
            const n = Math.min(blockSize - fill, v.byteLength - off);
            buf.set(v.subarray(off, off + n), fill);
            fill += n; off += n;
            if (fill === blockSize) await flushBuf();
          }
          if (bufPos + fill >= seg.end) { reader.cancel().catch(() => {}); break; }
        }
        await flushBuf();
        if (seg.pos < seg.end) throw new DownloadError('Connection closed early');
      } catch (e) {
        await flushBuf(); // bytes that did arrive are valid — keep them
        if (signal?.aborted) return;
        stats.retries++;
        if (isOffline()) {
          // Internet is down: wait as long as it takes, then carry on from the same byte.
          await Promise.race([waitForOnline(), abortPromise(signal)]);
          failures = 0;
          continue;
        }
        failures = seg.pos > startPos ? 0 : failures + 1; // only count attempts that made no progress
        if (failures > maxRetriesWithoutProgress) {
          fatal = e instanceof Error ? e : new Error(String(e));
          return;
        }
        await sleep(Math.min(30_000, 250 * 2 ** failures));
      } finally {
        inflight.delete(ctrl);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: connections }, async () => {
      while (!signal?.aborted && !fatal) {
        const seg = pending.shift() ?? steal();
        if (!seg) return;
        active.add(seg);
        try { await runSegment(seg); } finally { active.delete(seg); }
      }
    }));
  } finally {
    ticking = false;
    await ticker;
    await checkpoint();
    signal?.removeEventListener('abort', onAbort);
  }
  if (fatal) throw fatal;
  stats.completed = segments.every(s => s.pos >= s.end);
  return stats;
}
