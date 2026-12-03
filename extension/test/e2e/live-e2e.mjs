// Live end-to-end check for any share link: load the built extension in Chromium, scan the link,
// download everything through the real engine, then print (and optionally save) the size and
// SHA-256 of every downloaded file so it can be compared with an independent download.
//   npm run build && E2E_LINK='https://1drv.ms/f/…' node test/e2e/live-e2e.mjs [manifest.json]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.output/chrome-mv3');
const LINK = process.env.E2E_LINK;
if (!LINK) { console.error('Set E2E_LINK'); process.exit(2); }
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'gd-live-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: true, channel: 'chromium',
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const page = await ctx.newPage();
  page.on('console', m => m.type() === 'error' && console.log('[page error]', m.text()));
  await page.goto(`chrome-extension://${id}/dashboard.html`);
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
  const t0 = Date.now();
  await page.goto(`chrome-extension://${id}/dashboard.html?link=${encodeURIComponent(LINK)}`);
  await page.getByTestId('scan-result').waitFor({ timeout: 120_000 }).catch(async e => {
    console.log('SCAN FAILED:', (await page.locator('body').innerText()).slice(0, 800)); throw e;
  });
  console.log('SCAN:', (await page.getByTestId('scan-result').innerText()).split('\n').slice(0, 6).join(' | '));
  await page.getByTestId('start-download').click();
  await page.waitForFunction(() => ['Completed', 'Needs attention', 'Failed'].includes(document.querySelector('[data-testid=job-status]')?.textContent ?? ''), null, { timeout: 900_000 });
  console.log('STATUS:', await page.getByTestId('job-status').first().innerText(), '|', await page.getByTestId('job-counts').first().innerText(), `| ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const manifest = await page.evaluate(async () => {
    const out = {};
    const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
    const walk = async (dir, prefix) => {
      for await (const [name, h] of dir.entries()) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (h.kind === 'directory') { out[p + '/'] = 'dir'; await walk(h, p); continue; }
        const file = await h.getFile();
        out[p] = { size: file.size, sha256: hex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())) };
      }
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle('e2e-dest'), '');
    return out;
  });
  for (const [p, v] of Object.entries(manifest)) console.log(v === 'dir' ? `  [dir] ${p}` : `  ${v.size}\t${v.sha256.slice(0, 16)}…\t${p}`);
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(manifest, null, 2));
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
