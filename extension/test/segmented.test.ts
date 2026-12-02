import { describe, expect, it } from 'vitest';
import { bytesDone, downloadSegmented, initialSegments, type Segment, type Sink } from '../src/engine/segmented';

const MB = 1024 * 1024;
const byteAt = (i: number) => (i * 31 + (i >>> 9)) & 0xff;

interface ServerOpts { size: number; dropEvery?: number; rejectFirst?: number; ignoreRange?: boolean; chunk?: number; delayMs?: number }

/** In-memory stand-in for a cloud file server: Range support, random drops, expiring URLs. */
function fakeServer(o: ServerOpts) {
  const log = { requests: 0, bytesServed: 0, urls: [] as string[] };
  let rejections = o.rejectFirst ?? 0;
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    log.requests++;
    log.urls.push(url);
    if (url.includes('expired') && rejections-- > 0) return new Response('gone', { status: 403 });
    const range = /bytes=(\d+)-(\d*)/.exec(new Headers(init?.headers).get('Range') ?? '');
    const start = range && !o.ignoreRange ? Number(range[1]) : 0;
    const end = o.size;
    const signal = init?.signal;
    const chunk = o.chunk ?? 64 * 1024;
    const dropAt = o.dropEvery ? start + Math.floor(rand() * 2 * o.dropEvery) : Infinity;
    let pos = start;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (o.delayMs) await new Promise(r => setTimeout(r, o.delayMs));
        if (signal?.aborted) { ctrl.error(new Error('aborted')); return; }
        if (pos >= end) { ctrl.close(); return; }
        if (pos >= dropAt) { ctrl.error(new Error('connection reset')); return; }
        const n = Math.min(chunk, end - pos);
        const b = new Uint8Array(n);
        for (let i = 0; i < n; i++) b[i] = byteAt(pos + i);
        pos += n;
        log.bytesServed += n;
        ctrl.enqueue(b);
      },
    });
    return new Response(body, {
      status: range && !o.ignoreRange ? 206 : 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end - 1}/${end}` },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, log };
}

function memorySink(size: number) {
  const data = new Uint8Array(size);
  const sink: Sink = { write(buf, pos) { data.set(buf, pos); }, flush() {} };
  return { data, sink };
}

const verify = (data: Uint8Array, upto = data.length) => {
  for (let i = 0; i < upto; i++) if (data[i] !== byteAt(i)) return i;
  return -1;
};
const quickSleep = (ms: number) => new Promise<void>(r => setTimeout(r, Math.min(ms, 2)));

describe('downloadSegmented', () => {
  it('downloads every byte to the right place with parallel connections', async () => {
    const size = 24 * MB + 12345;
    const { fetchImpl } = fakeServer({ size });
    const { data, sink } = memorySink(size);
    const stats = await downloadSegmented({ size, connections: 6, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep });
    expect(stats.completed).toBe(true);
    expect(verify(data)).toBe(-1);
  });

  it('survives frequent dropped connections without re-downloading data', async () => {
    const size = 32 * MB;
    const { fetchImpl, log } = fakeServer({ size, dropEvery: 2 * MB });
    const { data, sink } = memorySink(size);
    const stats = await downloadSegmented({ size, connections: 4, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep });
    expect(stats.completed).toBe(true);
    expect(stats.retries).toBeGreaterThan(5);
    expect(verify(data)).toBe(-1);
    // Only partially-filled 1 MB write buffers can be lost per drop... and they are kept (flushed on error).
    expect(log.bytesServed - size).toBeLessThan(size * 0.05);
  });

  it('splits work so idle connections help with the biggest remaining part', async () => {
    const size = 40 * MB;
    const { fetchImpl } = fakeServer({ size });
    const { data, sink } = memorySink(size);
    // Start from one segment; the other 3 connections must steal work.
    const stats = await downloadSegmented({
      size, connections: 4, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep,
      segments: [{ start: 0, pos: 0, end: size }],
    });
    expect(stats.segments.length).toBeGreaterThan(1);
    expect(verify(data)).toBe(-1);
  });

  it('resumes from saved segments and fetches only what is missing', async () => {
    const size = 16 * MB;
    const { fetchImpl, log } = fakeServer({ size });
    const { data, sink } = memorySink(size);
    // Pretend an earlier run wrote the first half of each segment.
    const segments: Segment[] = initialSegments(size, 4).map(s => ({ ...s, pos: s.start + (s.end - s.start) / 2 }));
    for (const s of segments) for (let i = s.start; i < s.pos; i++) data[i] = byteAt(i);
    await downloadSegmented({ size, connections: 4, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep, segments });
    expect(verify(data)).toBe(-1);
    expect(log.bytesServed).toBeLessThanOrEqual(size / 2 + 4 * 64 * 1024);
  });

  it('gets a fresh URL when the link expires', async () => {
    const size = 8 * MB;
    const { fetchImpl } = fakeServer({ size, rejectFirst: 1 });
    const { data, sink } = memorySink(size);
    let calls = 0;
    const stats = await downloadSegmented({
      size, connections: 1, sink, fetchImpl, sleep: quickSleep,
      getUrl: async refresh => { calls++; return refresh ? 'fresh' : 'expired'; },
    });
    expect(stats.urlRefreshes).toBe(1);
    expect(calls).toBe(2);
    expect(verify(data)).toBe(-1);
  });

  it('checkpoints never claim bytes that were not written', async () => {
    const size = 16 * MB;
    const { fetchImpl } = fakeServer({ size, dropEvery: 3 * MB });
    const written = new Uint8Array(size);
    const sink: Sink = { write(buf, pos) { written.fill(1, pos, pos + buf.length); }, flush() {} };
    let violations = 0;
    await downloadSegmented({
      size, connections: 3, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep, checkpointMs: 1,
      onCheckpoint: segs => { for (const s of segs) for (let i = s.start; i < s.pos; i += 4096) if (!written[i]) violations++; },
    });
    expect(violations).toBe(0);
  });

  it('stops promptly when aborted and reports partial progress', async () => {
    const size = 64 * MB;
    const { fetchImpl } = fakeServer({ size, chunk: 16 * 1024, delayMs: 1 });
    const { sink } = memorySink(size);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 30);
    const stats = await downloadSegmented({ size, connections: 2, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep, signal: ctrl.signal });
    expect(stats.completed).toBe(false);
    expect(bytesDone(stats.segments)).toBeLessThan(size);
  });

  it('fails clearly if the server does not support byte ranges mid-file', async () => {
    const size = 8 * MB;
    const { fetchImpl } = fakeServer({ size, ignoreRange: true });
    const { sink } = memorySink(size);
    await expect(downloadSegmented({ size, connections: 2, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep }))
      .rejects.toThrow(/byte-range/);
  });

  it('waits out an internet outage without giving up', async () => {
    const size = 8 * MB;
    let offline = false, onlineWaits = 0, calls = 0;
    const { fetchImpl: real } = fakeServer({ size });
    const fetchImpl = (async (u: string, i?: RequestInit) => {
      calls++;
      if (calls <= 30) { offline = true; throw new TypeError('Failed to fetch'); }
      return real(u, i);
    }) as unknown as typeof fetch;
    const { data, sink } = memorySink(size);
    // The "network" is down for 30 attempts, far more than maxRetriesWithoutProgress.
    const stats = await downloadSegmented({
      size, connections: 1, sink, fetchImpl, getUrl: async () => 'u', sleep: quickSleep, maxRetriesWithoutProgress: 2,
      isOffline: () => offline,
      waitForOnline: async () => { onlineWaits++; if (onlineWaits > 28) offline = false; },
    });
    expect(stats.completed).toBe(true);
    expect(onlineWaits).toBeGreaterThan(2); // more than maxRetries — outages don't count
    expect(verify(data)).toBe(-1);
  });
});
