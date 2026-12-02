// Prototype segmented download engine — runs inside a dedicated Worker.
//
// Strategy:
//   - The file is split into byte ranges ("jobs"). `concurrency` workers each stream one
//     range at a time using HTTP Range requests.
//   - chunkSize = N MB  -> fixed-size ranges pulled from a queue.
//   - chunkSize = 0     -> "dynamic split" (download-manager style): start with one range per
//     connection; when a connection finishes it steals the back half of the largest
//     remaining range, so there are few requests and no slow tail.
//   - Bytes are written at their exact file offset as they arrive, so a dropped connection
//     resumes from the last byte written — nothing is downloaded twice.
//   - Progress (per-range position) is saved to IndexedDB every 500 ms, *after* the file is
//     flushed, so after a crash/kill the saved state never claims bytes that aren't on disk.
//
// Sinks:
//   'sah'      OPFS FileSystemSyncAccessHandle — writes in place, durable after flush()
//   'writable' FileSystemWritableFileStream   — the API used for user-picked folders
//   'null'     discard (network-only measurement)

const MB = 1024 * 1024;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('bench', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('state');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(key) {
  const db = await idb();
  return new Promise(res => {
    const r = db.transaction('state').objectStore('state').get(key);
    r.onsuccess = () => res(r.result);
  });
}
async function idbPut(key, val) {
  const db = await idb();
  return new Promise(res => {
    const t = db.transaction('state', 'readwrite');
    t.objectStore('state').put(val, key);
    t.oncomplete = res;
  });
}

async function openSink(kind, name, resume) {
  if (kind === 'null') return { write() {}, flush() {}, close() {} };
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(name, { create: true });
  if (kind === 'sah') {
    const h = await fh.createSyncAccessHandle();
    if (!resume) h.truncate(0);
    return {
      write(buf, pos) {
        let off = 0;
        while (off < buf.byteLength) off += h.write(buf.subarray(off), { at: pos + off });
      },
      flush() { h.flush(); },
      close() { h.close(); },
    };
  }
  if (kind === 'writable') {
    const t0 = performance.now();
    const w = await fh.createWritable({ keepExistingData: resume });
    const openMs = performance.now() - t0;
    return {
      openMs,
      async write(buf, pos) { await w.write({ type: 'write', position: pos, data: buf }); },
      flush() {},
      async close() { await w.close(); },
    };
  }
  throw new Error('unknown sink ' + kind);
}

async function download(opts) {
  const { url, size, chunkMB, concurrency, sink: sinkKind, name, resume, blockKB = 1024 } = opts;
  const block = blockKB * 1024;
  const stats = { requests: 0, retries: 0, received: 0, written: 0, wasted: 0 };
  const steal = !chunkMB;
  const minSplit = 4 * MB;

  let jobs = resume ? (await idbGet(name))?.jobs : null;
  const resumedFrom = jobs ? jobs.reduce((s, j) => s + (j.pos - j.start), 0) : 0;
  if (!jobs) {
    jobs = [];
    const step = steal ? Math.ceil(size / concurrency / (64 * 1024)) * 64 * 1024 : chunkMB * MB;
    for (let s = 0; s < size; s += step) jobs.push({ start: s, pos: s, end: Math.min(size, s + step) });
  }
  const sink = await openSink(sinkKind, name, resume);
  const pending = jobs.filter(j => j.pos < j.end);
  const active = new Set();

  // Periodic durable checkpoint: snapshot -> flush -> persist.
  let stopped = false;
  const checkpoint = async () => {
    const snap = jobs.map(j => ({ ...j }));
    sink.flush();
    await idbPut(name, { jobs: snap });
  };
  const ticker = (async () => {
    while (!stopped) {
      await sleep(500);
      if (stopped) break;
      await checkpoint();
      postMessage({ type: 'progress', done: jobs.reduce((s, j) => s + (j.pos - j.start), 0), size });
    }
  })();

  function stealJob() {
    let best = null;
    for (const j of active) if (!best || j.end - j.pos > best.end - best.pos) best = j;
    if (!best || best.end - best.pos < 2 * minSplit) return null;
    const mid = best.pos + Math.floor((best.end - best.pos) / 2 / (64 * 1024)) * 64 * 1024;
    const nj = { start: mid, pos: mid, end: best.end };
    best.end = mid;
    jobs.push(nj);
    return nj;
  }

  async function runJob(job) {
    let attempt = 0;
    while (job.pos < job.end) {
      const buf = new Uint8Array(block);
      let fill = 0;
      let bufPos = job.pos;
      const startPos = job.pos;
      const flushBuf = async () => {
        if (!fill) return;
        await sink.write(buf.subarray(0, fill), bufPos);
        stats.written += fill;
        bufPos += fill;
        job.pos = bufPos;
        fill = 0;
      };
      try {
        stats.requests++;
        const range = steal ? `bytes=${job.pos}-` : `bytes=${job.pos}-${job.end - 1}`;
        const res = await fetch(url, { headers: { Range: range }, cache: 'no-store' });
        if (res.status !== 206) throw new Error('HTTP ' + res.status);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          stats.received += value.byteLength;
          let v = value;
          const room = job.end - (bufPos + fill); // job.end may shrink when another worker steals
          if (v.byteLength > room) { stats.wasted += v.byteLength - Math.max(0, room); v = v.subarray(0, Math.max(0, room)); }
          let off = 0;
          while (off < v.byteLength) {
            const n = Math.min(block - fill, v.byteLength - off);
            buf.set(v.subarray(off, off + n), fill);
            fill += n; off += n;
            if (fill === block) await flushBuf();
          }
          if (bufPos + fill >= job.end) { reader.cancel().catch(() => {}); break; }
        }
        await flushBuf();
        attempt = 0;
      } catch (e) {
        const progressed = bufPos + fill > startPos;
        await flushBuf(); // bytes that did arrive are valid — keep them
        stats.retries++;
        if (progressed) attempt = 0; // a drop after real progress isn't a reason to back off hard
        await sleep(Math.min(5000, 100 * 2 ** attempt++));
      }
    }
  }

  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const job = pending.shift() || (steal ? stealJob() : null);
      if (!job) return;
      active.add(job);
      await runJob(job);
      active.delete(job);
    }
  }));
  const secs = (performance.now() - t0) / 1000;
  stopped = true;
  await ticker;
  await checkpoint();
  await sink.close();
  return { secs, MBps: (size - resumedFrom) / MB / secs, resumedFromMB: resumedFrom / MB, openMs: sink.openMs, ...stats, ranges: jobs.length };
}

async function verify(name, size) {
  const pattern = new Uint8Array(await (await fetch('/pattern')).arrayBuffer());
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getFileHandle(name)).getFile();
  if (file.size !== size) return { ok: false, reason: `size ${file.size} != ${size}` };
  const STEP = 16 * MB;
  let badPages = 0, firstBad = -1;
  for (let o = 0; o < size; o += STEP) {
    const dv = new DataView(await file.slice(o, Math.min(size, o + STEP)).arrayBuffer());
    for (let p = 0; p < dv.byteLength; p += 4096) {
      const page = (o + p) / 4096;
      let ok = dv.getUint32(p, true) === page >>> 0 &&
        dv.getUint32(p + 4, true) === (0xc0ffee00 ^ Math.floor(page / 2 ** 32)) >>> 0;
      for (let i = 8; ok && i < 24; i++) ok = dv.getUint8(p + i) === pattern[i];
      for (let i = 4080; ok && i < 4096; i++) ok = dv.getUint8(p + i) === pattern[i];
      if (!ok) { badPages++; if (firstBad < 0) firstBad = o + p; }
    }
  }
  return { ok: badPages === 0, badPages, firstBadOffset: firstBad };
}

async function writeBench({ sizeMB, blockMB }) {
  const root = await navigator.storage.getDirectory();
  const data = new Uint8Array(blockMB * MB).fill(7);
  const out = {};
  // SyncAccessHandle sequential write
  let fh = await root.getFileHandle('wb-sah', { create: true });
  let h = await fh.createSyncAccessHandle();
  h.truncate(0);
  let t = performance.now();
  for (let o = 0; o < sizeMB * MB; o += data.byteLength) h.write(data, { at: o });
  h.flush(); h.close();
  out.sahMBps = sizeMB / ((performance.now() - t) / 1000);
  // WritableFileStream sequential write + close (commit)
  fh = await root.getFileHandle('wb-w', { create: true });
  let w = await fh.createWritable();
  t = performance.now();
  for (let o = 0; o < sizeMB * MB; o += data.byteLength) await w.write(data);
  const tw = performance.now();
  await w.close();
  out.writableMBps = sizeMB / ((performance.now() - t) / 1000);
  out.writableCloseMs = performance.now() - tw;
  // Cost of re-opening an existing large file for append (what a "resume" would need)
  t = performance.now();
  w = await fh.createWritable({ keepExistingData: true });
  out.reopenKeepExistingMs = performance.now() - t;
  await w.abort();
  for (const n of ['wb-sah', 'wb-w']) await root.removeEntry(n);
  return out;
}

onmessage = async e => {
  const { cmd, args } = e.data;
  try {
    let result;
    if (cmd === 'download') result = await download(args);
    else if (cmd === 'verify') result = await verify(args.name, args.size);
    else if (cmd === 'writeBench') result = await writeBench(args);
    else if (cmd === 'remove') {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(args.name).catch(() => {});
      await idbPut(args.name, null);
      result = true;
    }
    postMessage({ type: 'done', result });
  } catch (err) {
    postMessage({ type: 'error', error: String(err && err.stack || err) });
  }
};
