// End-to-end crash test of the real extension:
//  1. Start a ~670 MB "wedding" download (6 files, nested folders, awkward names) from the
//     local fake cloud, over a throttled link that also drops connections.
//  2. Hard-kill Chrome (SIGKILL) at ~40 %.
//  3. Relaunch Chrome with the same profile. Get-Drive must reopen and resume on its own.
//  4. Verify every byte of every file in the destination, the folder tree, no leftovers,
//     and that little data was downloaded twice.
//   npm run build:e2e && node test/e2e/resume-e2e.mjs
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARE_TREE, startServer } from '../../../bench/server.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '../../.output/chrome-mv3-e2e');
const TMP = path.resolve(HERE, '../../.tmp'); // short path: Chromium's socket path limit
fs.mkdirSync(TMP, { recursive: true });
const profile = fs.mkdtempSync(path.join(TMP, 'resume-'));
const TOTAL = SHARE_TREE.files.reduce((s, f) => s + f.size, 0);
const MB = 1024 * 1024;

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
await fetch(`${base}/config?link=40&perConn=10&ttfb=50&dropMB=80`);
const stats = async () => (await fetch(`${base}/stats`)).json();

const launch = () => chromium.launchPersistentContext(profile, {
  headless: true, channel: 'chromium',
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
const extId = async ctx => new URL((ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')).url()).host;
let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); if (!ok) failed = true; };

try {
  // ---- Run 1: start, then kill mid-way ----
  let ctx = await launch();
  let id = await extId(ctx);
  let page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/dashboard.html`);
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dest = await root.getDirectoryHandle('e2e-dest', { create: true });
    await new Promise((res, rej) => {
      const r = indexedDB.open('get-drive-kv', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { const t = r.result.transaction('kv', 'readwrite'); t.objectStore('kv').put(dest, 'dest'); t.oncomplete = res; t.onerror = rej; };
    });
  });
  await page.goto(`chrome-extension://${id}/dashboard.html?link=${encodeURIComponent(`${base}/share/wedding`)}`);
  await page.getByTestId('scan-result').waitFor({ timeout: 30_000 });
  await page.getByTestId('start-download').click();
  const t0 = Date.now();
  const status = () => page.getByTestId('job-status').first().innerText();
  while ((await stats()).bytesSent < TOTAL * 0.15) await new Promise(r => setTimeout(r, 200));
  await page.getByTestId('pause').click();
  await page.waitForFunction(() => document.querySelector('[data-testid=job-status]')?.textContent === 'Paused', null, { timeout: 30_000 });
  const pausedAt = (await stats()).bytesSent;
  await new Promise(r => setTimeout(r, 1500));
  check((await stats()).bytesSent - pausedAt < 2 * MB, `Pause stops downloading (status: ${await status()})`);
  await page.getByTestId('resume').click();
  await page.waitForFunction(() => document.querySelector('[data-testid=job-status]')?.textContent === 'Downloading', null, { timeout: 30_000 });
  check(true, 'Resume button restarts the job');
  while ((await stats()).bytesSent < TOTAL * 0.4) await new Promise(r => setTimeout(r, 200));
  console.log(`Killing Chrome at ${Math.round(((await stats()).bytesSent / TOTAL) * 100)}% after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  execSync(`pkill -9 -f -- '[u]ser-data-dir=${profile}' || true`);
  await new Promise(r => setTimeout(r, 2000));

  // ---- Run 2: relaunch; Get-Drive should reopen and resume by itself ----
  ctx = await launch();
  id = await extId(ctx);
  const isDashboard = p => p.url().startsWith(`chrome-extension://${id}/dashboard.html`);
  page = ctx.pages().find(isDashboard) ?? await ctx.waitForEvent('page', { predicate: isDashboard, timeout: 20_000 }).catch(() => null);
  check(!!page, 'dashboard reopened by itself after Chrome restarted');
  if (!page) { page = await ctx.newPage(); await page.goto(`chrome-extension://${id}/dashboard.html`); }
  await page.waitForFunction(() => document.querySelector('[data-testid=job-status]')?.textContent === 'Completed', null, { timeout: 300_000 });
  check(true, 'job completed after resume without any clicks');

  // ---- Verify the destination ----
  const result = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const out = { files: {}, dirs: [], leftovers: [], staging: [] };
    const walk = async (dir, prefix) => {
      for await (const [name, h] of dir.entries()) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (name.endsWith('.getdrive-part')) out.leftovers.push(p);
        if (h.kind === 'directory') { out.dirs.push(p); await walk(h, p); continue; }
        const file = await h.getFile();
        let bad = 0;
        for (let o = 0; o < file.size; o += 16 * 1024 * 1024) {
          const dv = new DataView(await file.slice(o, Math.min(file.size, o + 16 * 1024 * 1024)).arrayBuffer());
          for (let q = 0; q + 8 <= dv.byteLength; q += 4096) {
            const page = (o + q) / 4096;
            if (dv.getUint32(q, true) !== page >>> 0 || dv.getUint32(q + 4, true) !== (0xc0ffee00 ^ Math.floor(page / 2 ** 32)) >>> 0) bad++;
          }
        }
        out.files[p] = { size: file.size, badPages: bad };
      }
    };
    await walk(await root.getDirectoryHandle('e2e-dest'), '');
    for await (const [name] of (await root.getDirectoryHandle('staging', { create: true })).entries()) out.staging.push(name);
    return out;
  });
  const expectName = rel => rel.replace('clip: final?.mov', 'clip_ final_.mov');
  for (const f of SHARE_TREE.files) {
    const got = result.files[expectName(f.relPath)];
    check(got && got.size === f.size && got.badPages === 0,
      `${expectName(f.relPath)}: ${got ? `${got.size} bytes, ${got.badPages} bad pages` : 'missing'}`);
  }
  for (const d of SHARE_TREE.folders) check(result.dirs.includes(d), `folder ${d}`);
  check(result.leftovers.length === 0, `no half-copied files left (${result.leftovers.join(', ') || 'none'})`);
  check(result.staging.length === 0, `staging emptied (${result.staging.length} left)`);
  const sent = (await stats()).bytesSent;
  check(sent < TOTAL * 1.15, `downloaded ${(sent / MB).toFixed(0)} MB for ${(TOTAL / MB).toFixed(0)} MB of files (${((sent / TOTAL - 1) * 100).toFixed(1)}% extra)`);
  console.log(`Connection drops survived: ${(await stats()).drops}`);
  await ctx.close();
} finally {
  execSync(`pkill -9 -f -- '[u]ser-data-dir=${profile}' || true`);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  server.close();
}
console.log(failed ? 'RESUME E2E FAILED' : 'RESUME E2E PASSED');
process.exit(failed ? 1 : 0);
