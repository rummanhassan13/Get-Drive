// Test file server that behaves like a slow / throttled / flaky cloud drive.
//
// - Serves a virtual file of any size at /file?size=<bytes> with full HTTP Range support.
//   Content is deterministic: every 4 KiB page starts with an 8-byte stamp of its page
//   index, followed by a fixed pseudo-random pattern, so the client can prove every byte
//   landed at the right offset.
// - Network conditions are set via /config:
//     link     total bandwidth shared by all connections (MB/s, 0 = unlimited)
//     perConn  bandwidth cap per request/connection (MB/s, 0 = unlimited) — models servers
//              that throttle each connection, which is what download managers work around
//     ttfb     delay before each response starts (ms) — models latency + server think time
//     dropMB   mean MB sent before a connection is killed (0 = never) — models flaky links
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE = 4096;
const SLICE = 64 * 1024;
const MB = 1024 * 1024;

// Seeded PRNG so pattern is identical across runs.
function makePattern() {
  const p = Buffer.alloc(PAGE);
  let x = 0x9e3779b9;
  for (let i = 0; i < PAGE; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    p[i] = x & 0xff;
  }
  return p;
}
export const PATTERN = makePattern();
const TEMPLATE = Buffer.alloc(SLICE + 2 * PAGE);
for (let i = 0; i < TEMPLATE.length; i += PAGE) PATTERN.copy(TEMPLATE, i);

function fill(buf, off) {
  const L = buf.length;
  TEMPLATE.copy(buf, 0, off % PAGE, (off % PAGE) + L);
  const stamp = Buffer.alloc(8);
  let page = Math.floor(off / PAGE);
  for (let ps = page * PAGE; ps < off + L; page++, ps += PAGE) {
    stamp.writeUInt32LE(page >>> 0, 0);
    stamp.writeUInt32LE((0xc0ffee00 ^ Math.floor(page / 2 ** 32)) >>> 0, 4);
    for (let i = 0; i < 8; i++) {
      const at = ps + i - off;
      if (at >= 0 && at < L) buf[at] = stamp[i];
    }
  }
}

class Bucket {
  constructor(bytesPerSec) {
    this.rate = bytesPerSec;
    this.tokens = 0;
    this.last = performance.now();
  }
  async take(n) {
    if (!this.rate) return;
    for (;;) {
      const now = performance.now();
      this.tokens = Math.min(this.rate * 0.05, this.tokens + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      if (this.tokens >= n) { this.tokens -= n; return; }
      const wait = ((n - this.tokens) / this.rate) * 1000;
      await new Promise(r => setTimeout(r, Math.max(1, wait)));
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export const SHARE_TREE = {
  title: 'Test Wedding',
  folders: ['Haldi', 'Haldi/Cam A', 'Haldi/Cam B', 'Mehndi', 'Empty Folder'],
  files: [
    { relPath: 'Haldi/Cam A/C0001.MP4', size: 300 * MB },
    { relPath: 'Haldi/Cam A/C0002.MP4', size: 120 * MB + 12345 },
    { relPath: 'Haldi/Cam B/C0001.MP4', size: 200 * MB + 4096 },
    { relPath: 'Mehndi/clip: final?.mov', size: 50 * MB + 7 },
    { relPath: 'Mehndi/notes.txt', size: 1000 },
    { relPath: 'Mehndi/empty.txt', size: 0 },
  ],
};
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

export function startServer(port = 0) {
  let cfg = { link: 0, perConn: 0, ttfb: 0, dropMB: 0 };
  let link = new Bucket(0);
  let stats = { requests: 0, bytesSent: 0, drops: 0 };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/config') {
      for (const k of Object.keys(cfg)) if (url.searchParams.has(k)) cfg[k] = Number(url.searchParams.get(k));
      link = new Bucket(cfg.link * MB);
      stats = { requests: 0, bytesSent: 0, drops: 0 };
      res.end(JSON.stringify(cfg));
      return;
    }
    if (url.pathname === '/stats') { res.end(JSON.stringify(stats)); return; }
    if (url.pathname === '/pattern') { res.end(PATTERN); return; }
    if (url.pathname === '/share/tree') {
      // A small "wedding" share for the extension's end-to-end tests.
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(SHARE_TREE));
      return;
    }
    if (url.pathname === '/file') {
      const size = Number(url.searchParams.get('size'));
      stats.requests++;
      let start = 0, end = size - 1, status = 200;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        status = 206;
        if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
      }
      if (cfg.ttfb) await sleep(cfg.ttfb);
      res.writeHead(status, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'ETag': `"v-${size}"`,
        'Cache-Control': 'no-store',
        ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      });
      if (req.method === 'HEAD') { res.end(); return; }
      const conn = new Bucket(cfg.perConn * MB);
      const dropAfter = cfg.dropMB ? -Math.log(1 - Math.random()) * cfg.dropMB * MB : Infinity;
      let sent = 0, closed = false;
      req.on('close', () => { closed = true; });
      let pos = start;
      while (pos <= end && !closed) {
        const n = Math.min(SLICE, end - pos + 1);
        await conn.take(n);
        await link.take(n);
        if (closed) break;
        if (sent + n > dropAfter) { stats.drops++; req.socket.destroy(); return; }
        const buf = Buffer.allocUnsafe(n);
        fill(buf, pos);
        pos += n; sent += n; stats.bytesSent += n;
        if (!res.write(buf)) await new Promise(r => res.once('drain', r));
      }
      res.end();
      return;
    }
    // static files for the test page
    const f = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!f.startsWith(PUBLIC) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startServer(Number(process.env.PORT || 8787));
  console.log(`bench server on http://127.0.0.1:${s.address().port}`);
}
