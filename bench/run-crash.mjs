// Crash/resume test: start a 1 GB download, hard-kill the whole browser (SIGKILL — like a
// power cut or Chrome crash) at ~50%, relaunch, resume, and verify every byte.
// Runs once per write method. Also measures raw disk-write speed of each method.
//   node bench/run-crash.mjs
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './server.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const MB = 1024 * 1024;
const SIZE = 1024 * MB;
const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
await fetch(`${base}/config?link=25&perConn=0&ttfb=100&dropMB=0`);

async function open(dir) {
  const ctx = await chromium.launchPersistentContext(dir, { headless: true });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto(base + '/');
  return { ctx, page };
}

const results = {};
for (const sink of ['sah', 'writable']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gd-crash-${sink}-`));
  const name = `crash-${sink}`;
  const args = { url: `/file?size=${SIZE}`, size: SIZE, concurrency: 4, chunkMB: 0, sink, name };

  // Phase 1: download until ~50%, then SIGKILL every Chromium process using this profile.
  let { page } = await open(dir);
  page.evaluate(a => window.run('download', a), args).catch(() => {});
  for (;;) {
    await new Promise(r => setTimeout(r, 200));
    const p = await page.evaluate(() => window.progress).catch(() => null);
    if (p && p.done >= SIZE / 2) break;
  }
  execSync(`pkill -9 -f -- '[u]ser-data-dir=${dir}' || true`); // [u] so pkill doesn't match its own shell
  await new Promise(r => setTimeout(r, 1500));

  // Phase 2: relaunch, look at what survived, resume, verify.
  ({ page } = await open(dir));
  const survived = await page.evaluate(async name => {
    const root = await navigator.storage.getDirectory();
    const f = await (await root.getFileHandle(name)).getFile();
    return f.size;
  }, name);
  const r = await page.evaluate(a => window.run('download', { ...a, resume: true }), args);
  const v = await page.evaluate(a => window.run('verify', a), { name, size: SIZE });
  results[sink] = {
    fileBytesOnDiskAfterKillMB: +(survived / MB).toFixed(1),
    resumedFromMB: +r.resumedFromMB.toFixed(1),
    reopenMs: r.openMs ? Math.round(r.openMs) : undefined,
    verified: v.ok, badPages: v.badPages,
  };
  console.log(sink, JSON.stringify(results[sink]));

  if (sink === 'sah') {
    results.diskWrite = await page.evaluate(() => window.run('writeBench', { sizeMB: 2048, blockMB: 4 }));
    console.log('diskWrite', JSON.stringify(results.diskWrite));
  }
  execSync(`pkill -9 -f -- '[u]ser-data-dir=${dir}' || true`); // [u] so pkill doesn't match its own shell
  await new Promise(r => setTimeout(r, 1500));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
fs.writeFileSync(new URL('./results/crash.json', import.meta.url), JSON.stringify(results, null, 2));
server.close();
process.exit(0);
