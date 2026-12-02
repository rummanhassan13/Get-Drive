// End-to-end: load the built extension in Chromium, scan a real public Google Drive folder,
// download everything through the real engine (staging → destination), and compare every
// file byte-for-byte with a direct download.
//   npm run build && node test/e2e/drive-e2e.mjs
// The destination is an OPFS folder because the native folder picker can't be automated.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.output/chrome-mv3');
const LINK = process.env.E2E_LINK || 'https://drive.google.com/drive/folders/1KpLl_1tcK0eeehzN980zbG-3M2nhbVks?usp=sharing';
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'gd-e2e-'));

const ctx = await chromium.launchPersistentContext(profile, {
  headless: true,
  channel: 'chromium', // full Chromium build: the headless shell can't load extensions
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  ...(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY } } : {}),
});
const fail = msg => { console.error('FAIL:', msg); process.exitCode = 1; };
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const page = await ctx.newPage();
  page.on('console', m => m.type() === 'error' && console.log('[page error]', m.text()));
  await page.goto(`chrome-extension://${id}/dashboard.html`);

  // Use an OPFS folder as the "chosen folder".
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('e2e-dest', { recursive: true }).catch(() => {});
    const dest = await root.getDirectoryHandle('e2e-dest', { create: true });
    await new Promise((res, rej) => {
      const r = indexedDB.open('get-drive-kv', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { const t = r.result.transaction('kv', 'readwrite'); t.objectStore('kv').put(dest, 'dest'); t.oncomplete = res; t.onerror = rej; };
    });
  });
  await page.goto(`chrome-extension://${id}/dashboard.html?link=${encodeURIComponent(LINK)}`);
  await page.getByTestId('scan-result').waitFor({ timeout: 60_000 });
  const summary = await page.getByTestId('scan-result').innerText();
  console.log('SCAN:', summary.split('\n').slice(0, 6).join(' | '));

  const jobDone = () => page.waitForFunction(() => document.querySelector('[data-testid=job-status]')?.textContent === 'Completed', null, { timeout: 300_000 });
  await page.getByTestId('start-download').click();
  await jobDone();
  console.log('DOWNLOAD:', await page.getByTestId('job-counts').first().innerText());

  // Read back every file from the destination and hash it.
  const got = await page.evaluate(async () => {
    const out = {};
    const walk = async (dir, prefix) => {
      for await (const [name, h] of dir.entries()) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (h.kind === 'directory') { out[p + '/'] = 'dir'; await walk(h, p); }
        else out[p] = Array.from(new Uint8Array(await (await h.getFile()).arrayBuffer()));
      }
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle('e2e-dest'), '');
    return out;
  });
  const expected = {
    'fractal.jpg': '1Z2VYnXb01h-3uvEptoQ48Fo__eAn0wc1',
    'this is a file.txt': '14xzOzvKjP0at07jfonV7qVrTKoctFijz',
    'tux.jpg': '1wlapSEt6N9Ayf7fzCTOkra_4GIg-cqeD',
    'directory-1/directory-1-0/lego-doge.jpg': '1RyMSM4CR-1N-7l3d0zbxi5u6rKJd4TGv',
    'directory-1/directory-1-2/earth.jpg': '17-rOnPM7pm-WZYArESIe-uSR_QGbPLIP',
    'directory-1/directory-1-2/sun.jpg': '1e7MqAJkHDcdmqTuiU4Non4xeYo0qE_sE',
  };
  for (const dir of ['directory-0/', 'directory-1/directory-1-1/']) if (got[dir] !== 'dir') fail(`missing empty folder ${dir}`);
  for (const [rel, fileId] of Object.entries(expected)) {
    if (!got[rel]) { fail(`missing ${rel}`); continue; }
    const res = await fetch(`https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`);
    const want = createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
    const have = createHash('sha256').update(Buffer.from(got[rel])).digest('hex');
    console.log(`${have === want ? 'OK  ' : 'BAD '} ${rel} (${got[rel].length} bytes)`);
    if (have !== want) fail(`content mismatch ${rel}`);
  }

  // A second job for the same link into the same folder must skip everything.
  await page.goto(`chrome-extension://${id}/dashboard.html?link=${encodeURIComponent(LINK)}`);
  await page.getByTestId('scan-result').waitFor({ timeout: 60_000 });
  await page.getByTestId('start-download').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=job-row]').length === 2, null, { timeout: 30_000 });
  await jobDone();
  const counts = await page.getByTestId('job-counts').first().innerText();
  console.log('RERUN:', counts);
  if (!/6 already there/.test(counts)) fail('second job did not skip existing files');
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(process.exitCode ? 'E2E FAILED' : 'E2E PASSED');
