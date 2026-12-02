// Runs the download engine in real (headless) Chromium against the throttled test server
// and sweeps chunk size × parallel connections across several network scenarios.
//   node bench/run-sweep.mjs [scenarioName ...]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // uses NODE_PATH if not installed locally
import fs from 'node:fs';
import { startServer } from './server.mjs';

const MB = 1024 * 1024;
const SCENARIOS = {
  smoke: { cfg: { link: 40, perConn: 0, ttfb: 20, dropMB: 8 }, sizeMB: 64, conc: [3], chunks: [4, 0] },
  // Good home fibre, server does not throttle connections.
  fast: { cfg: { link: 60, perConn: 0, ttfb: 100, dropMB: 0 }, sizeMB: 512,
    conc: [1, 2, 4, 6], chunks: [1, 4, 16, 64, 0] },
  // Server caps each connection (common for cloud drives) — where download managers shine.
  throttled: { cfg: { link: 20, perConn: 4, ttfb: 200, dropMB: 0 }, sizeMB: 256,
    conc: [1, 2, 4, 6], chunks: [1, 4, 16, 64, 0] },
  // Unstable connection: random disconnects every ~30 MB per connection on average.
  flaky: { cfg: { link: 12, perConn: 5, ttfb: 250, dropMB: 30 }, sizeMB: 512,
    conc: [1, 4], chunks: [4, 16, 64, 0] },
};

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENARIOS);
const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(base + '/');

const all = {};
for (const name of names) {
  const sc = SCENARIOS[name];
  const q = new URLSearchParams(sc.cfg);
  all[name] = { config: sc.cfg, sizeMB: sc.sizeMB, runs: [] };
  console.log(`\n== ${name} ${JSON.stringify(sc.cfg)} file=${sc.sizeMB}MB`);
  for (const conc of sc.conc) {
    for (const chunkMB of sc.chunks) {
      await (await fetch(`${base}/config?${q}`)).text();
      const size = sc.sizeMB * MB;
      const file = `f-${name}-${conc}-${chunkMB}`;
      const r = await page.evaluate(([size, conc, chunkMB, file]) =>
        window.run('download', { url: `/file?size=${size}`, size, concurrency: conc, chunkMB, sink: 'sah', name: file }),
        [size, conc, chunkMB, file]);
      const v = await page.evaluate(([file, size]) => window.run('verify', { name: file, size }), [file, size]);
      await page.evaluate(file => window.run('remove', { name: file }), file);
      const srv = await (await fetch(`${base}/stats`)).json();
      const limit = Math.min(sc.cfg.link || Infinity, sc.cfg.perConn ? sc.cfg.perConn * conc : Infinity);
      const row = { conc, chunk: chunkMB ? `${chunkMB}MB` : 'dynamic', MBps: +r.MBps.toFixed(2),
        pctOfPossible: limit === Infinity ? null : Math.round((r.MBps / limit) * 100),
        pctOfLink: Math.round((r.MBps / sc.cfg.link) * 100),
        requests: r.requests, retries: r.retries, drops: srv.drops,
        overheadMB: +((srv.bytesSent - size) / MB).toFixed(1), verified: v.ok };
      all[name].runs.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
fs.writeFileSync(new URL(`./results/sweep-${names.join('-')}.json`, import.meta.url), JSON.stringify(all, null, 2));
await browser.close();
server.close();
