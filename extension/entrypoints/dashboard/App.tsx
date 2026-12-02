import { useEffect, useMemo, useRef, useState } from 'react';
import { EngineClient } from '../../src/engine/engineClient';
import { ensureDestFolders } from '../../src/engine/staging';
import { formatBytes, formatDuration, formatSpeed } from '../../src/lib/format';
import { kvGet, kvSet } from '../../src/lib/kv';
import { PathAllocator, sanitizePath } from '../../src/lib/paths';
import { buildTree } from '../../src/lib/tree';
import { createProviders, findProvider, installHeaderRules } from '../../src/providers';
import type { Provider, RemoteFile, ScanResult } from '../../src/providers';
import { Button, Card, FolderTree, ProgressBar, Status } from '../../src/ui/components';

const providers = createProviders();
let engineSingleton: EngineClient | null = null;
const engine = () => (engineSingleton ??= new EngineClient());
const SPEED_TEST_SECONDS = 12;
const CONNECTION_STEPS = [1, 4, 6];

type Log = { t: string; msg: string };
interface SpeedRow { connections: number; bytesPerSec?: number; error?: string }
interface LoginRow { service: string; state: 'ok' | 'none' | 'blocked'; detail: string }

function stableKey(s: string): string {
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'dl-' + (h >>> 0).toString(16);
}

async function fileExistsWithSize(root: FileSystemDirectoryHandle, relPath: string, size?: number): Promise<boolean> {
  if (size === undefined) return false;
  try {
    let dir = root;
    const parts = relPath.split('/');
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
    return (await (await dir.getFileHandle(parts[parts.length - 1])).getFile()).size === size;
  } catch { return false; }
}

export default function App() {
  const [link, setLink] = useState(() => new URLSearchParams(location.search).get('link') ?? '');
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState('');
  const [scan, setScan] = useState<{ provider: Provider; result: ScanResult; link: string } | null>(null);
  const [scanError, setScanError] = useState<{ message: string; detail?: string } | null>(null);
  const [speed, setSpeed] = useState<SpeedRow[] | null>(null);
  const [speedRunning, setSpeedRunning] = useState<string | null>(null);
  const [dest, setDest] = useState<FileSystemDirectoryHandle | null>(null);
  const [destPermission, setDestPermission] = useState<PermissionState | null>(null);
  const [diskResult, setDiskResult] = useState<{ stagingBytesPerSec: number; destBytesPerSec: number } | null>(null);
  const [diskRunning, setDiskRunning] = useState<string | null>(null);
  const [crashPending, setCrashPending] = useState<{ sizeMB: number } | null>(null);
  const [crashResult, setCrashResult] = useState<{ destBytes: number | null; stagingBytes: number | null; leftoverTemp: boolean; sizeMB: number } | null>(null);
  const [logins, setLogins] = useState<LoginRow[] | null>(null);
  const [dl, setDl] = useState<{ index: number; total: number; name: string; fileDone: number; fileSize: number; bytesDone: number; bytesTotal: number; startedAt: number; phase: string } | null>(null);
  const [dlSummary, setDlSummary] = useState<{ done: number; skipped: number; failed: { path: string; error: string }[]; secs: number; bytes: number } | null>(null);
  const cancelDl = useRef(false);
  const [logs, setLogs] = useState<Log[]>([]);
  const log = (msg: string) => setLogs(l => [...l.slice(-300), { t: new Date().toLocaleTimeString(), msg }]);

  const provider = useMemo(() => findProvider(providers, link), [link]);
  const tree = useMemo(() => (scan ? buildTree(scan.result.title, scan.result.folders, scan.result.files) : null), [scan]);
  const downloadable = useMemo(() => scan?.result.files.filter(f => f.kind === 'file') ?? [], [scan]);
  const nativeDocs = (scan?.result.files.length ?? 0) - downloadable.length;

  useEffect(() => {
    (async () => {
      const saved = await kvGet<FileSystemDirectoryHandle>('dest');
      if (saved) { setDest(saved); setDestPermission(await saved.queryPermission({ mode: 'readwrite' })); }
      setCrashPending((await kvGet<{ sizeMB: number }>('crashTest')) ?? null);
    })();
    if (link && findProvider(providers, link)) void runScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runScan() {
    const p = findProvider(providers, link);
    if (!p) return;
    setScanning(true); setScanError(null); setScan(null); setSpeed(null); setDlSummary(null);
    log(`Scanning ${p.label} link…`);
    try {
      if (p.id === 'dropbox') await installHeaderRules();
      const result = await p.scan(link.trim(), pr => setScanMsg(`${pr.message ?? ''} ${pr.folders} folders, ${pr.files} files`));
      setScan({ provider: p, result, link: link.trim() });
      log(`Scan done: ${result.files.length} files in ${result.folders.length} folders`);
    } catch (e: any) {
      setScanError({ message: e.message, detail: e.detail });
      log(`Scan failed: ${e.message}${e.detail ? ` (${e.detail})` : ''}`);
    } finally { setScanning(false); setScanMsg(''); }
  }

  async function runSpeedTest() {
    if (!scan) return;
    const file = [...downloadable].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    if (!file) return;
    const rows: SpeedRow[] = [];
    setSpeed([]);
    log(`Speed test on "${file.relPath}" (${formatBytes(file.size)})`);
    for (const connections of CONNECTION_STEPS) {
      setSpeedRunning(`${connections} connection${connections > 1 ? 's' : ''}…`);
      try {
        const r = await scan.provider.resolve(file, scan.link);
        const res = await engine().call('download', {
          key: 'speed-test.bin', url: r.url, size: r.size, connections, seconds: SPEED_TEST_SECONDS,
        }, { refreshUrl: async () => (await scan.provider.resolve(file, scan.link)).url });
        rows.push({ connections, bytesPerSec: res.bytesPerSec });
        log(`  ${connections} conn: ${formatSpeed(res.bytesPerSec)} (${res.requests} requests, ${res.retries} retries)`);
      } catch (e: any) {
        rows.push({ connections, error: e.message });
        log(`  ${connections} conn: failed — ${e.message}`);
      } finally {
        await engine().call('deleteStaging', { key: 'speed-test.bin' });
      }
      setSpeed([...rows]);
    }
    setSpeedRunning(null);
  }

  async function pickDest() {
    try {
      const h = await window.showDirectoryPicker({ id: 'get-drive-dest', mode: 'readwrite' });
      setDest(h); setDestPermission('granted'); await kvSet('dest', h);
      log(`Destination folder: ${h.name}`);
    } catch { /* user cancelled */ }
  }

  async function regrant() {
    if (!dest) return;
    setDestPermission(await dest.requestPermission({ mode: 'readwrite' }));
  }

  async function runDiskTest() {
    if (!dest) return;
    setDiskResult(null);
    try {
      const r = await engine().call('diskTest', { sizeMB: 1024, dest }, {
        onEvent: e => setDiskRunning(`${e.phase === 'copy' ? 'Copying to your folder' : 'Writing to staging'}… ${Math.round((e.done / e.size) * 100)}%`),
      });
      setDiskResult(r);
      log(`Disk test: staging ${formatSpeed(r.stagingBytesPerSec)}, destination ${formatSpeed(r.destBytesPerSec)}`);
    } catch (e: any) { log(`Disk test failed: ${e.message}`); }
    finally { setDiskRunning(null); }
  }

  async function startCrashTest() {
    if (!dest) return;
    setDiskRunning('Preparing crash test (writing 512 MB both ways)…');
    try {
      await engine().call('crashTestStart', { sizeMB: 512, dest });
      await kvSet('crashTest', { sizeMB: 512 });
      setCrashPending({ sizeMB: 512 });
      log('Crash test armed. Waiting for Chrome to be force-quit.');
    } catch (e: any) { log(`Crash test failed to start: ${e.message}`); }
    finally { setDiskRunning(null); }
  }

  async function checkCrashTest() {
    if (!dest || !crashPending) return;
    const r = await engine().call('crashTestCheck', { dest });
    setCrashResult({ ...r, sizeMB: crashPending.sizeMB });
    log(`Crash test: direct-to-folder kept ${formatBytes(r.destBytes ?? 0)}, staging kept ${formatBytes(r.stagingBytes ?? 0)}`);
    await engine().call('crashTestCleanup', { dest });
    await kvSet('crashTest', null);
    setCrashPending(null);
  }

  async function checkLogins() {
    const rows: LoginRow[] = [];
    const probe = async (service: string, cookieDomain: string, url: string) => {
      const cookies = await chrome.cookies.getAll({ domain: cookieDomain });
      try {
        const res = await fetch(url, { credentials: 'include', redirect: 'manual', cache: 'no-store' });
        if (res.type === 'opaqueredirect' || res.status >= 300) {
          rows.push({ service, state: 'none', detail: cookies.length ? 'Not signed in (public links still work)' : 'Not signed in (public links still work)' });
        } else {
          rows.push({ service, state: 'ok', detail: 'Signed in — the extension can use your login' });
        }
      } catch (e: any) {
        rows.push({ service, state: 'blocked', detail: `Request failed: ${e.message}` });
      }
    };
    await probe('Google Drive', 'google.com', 'https://drive.google.com/drive/my-drive');
    await probe('Dropbox', 'dropbox.com', 'https://www.dropbox.com/home');
    setLogins(rows);
    rows.forEach(r => log(`Login check ${r.service}: ${r.detail}`));
  }

  async function downloadAll() {
    if (!scan || !dest) return;
    cancelDl.current = false;
    setDlSummary(null);
    const alloc = new PathAllocator();
    const items = downloadable.map(f => ({ file: f, local: alloc.allocate(f.relPath) }));
    const bytesTotal = downloadable.reduce((s, f) => s + (f.size ?? 0), 0);
    const failed: { path: string; error: string }[] = [];
    let done = 0, skipped = 0, bytesDone = 0;
    const t0 = Date.now();
    await chrome.power.requestKeepAwake('system');
    log(`Download started: ${items.length} files, ${formatBytes(bytesTotal)} → "${dest.name}"`);
    try {
      await ensureDestFolders(dest, scan.result.folders.map(sanitizePath));
      for (let i = 0; i < items.length && !cancelDl.current; i++) {
        const { file, local } = items[i];
        setDl({ index: i, total: items.length, name: local, fileDone: 0, fileSize: file.size ?? 0, bytesDone, bytesTotal, startedAt: t0, phase: 'Starting' });
        if (await fileExistsWithSize(dest, local, file.size)) {
          skipped++; bytesDone += file.size ?? 0;
          log(`Skip (already in folder): ${local}`);
          continue;
        }
        try {
          await downloadOne(scan.provider, scan.link, file, local, d => setDl(s => s && { ...s, ...d }));
          done++;
          bytesDone += file.size ?? 0;
          log(`Saved: ${local}`);
        } catch (e: any) {
          failed.push({ path: local, error: e.message });
          log(`Failed: ${local} — ${e.message}`);
        }
      }
    } finally {
      chrome.power.releaseKeepAwake();
      const secs = (Date.now() - t0) / 1000;
      setDl(null);
      setDlSummary({ done, skipped, failed, secs, bytes: bytesDone });
      log(`Download finished: ${done} saved, ${skipped} skipped, ${failed.length} failed in ${formatDuration(secs)}`);
    }
  }

  async function downloadOne(p: Provider, shareUrl: string, file: RemoteFile, local: string, update: (d: Partial<NonNullable<typeof dl>>) => void) {
    const resolved = await p.resolve(file, shareUrl);
    const key = stableKey(file.remoteId);
    update({ phase: 'Downloading', fileSize: resolved.size });
    await engine().call('download', { key, url: resolved.url, size: resolved.size, connections: 6 }, {
      refreshUrl: async () => (await p.resolve(file, shareUrl)).url,
      onEvent: e => { if (e.kind === 'progress') update({ fileDone: e.done }); },
    });
    update({ phase: 'Copying to your folder' });
    await engine().call('copyToDest', { key, dest, relPath: local, deleteAfter: true }, {
      onEvent: e => update({ fileDone: e.copied, fileSize: e.total }),
    });
  }

  function copyReport() {
    const report = {
      app: 'Get-Drive', version: chrome.runtime.getManifest().version, browser: navigator.userAgent,
      provider: scan?.provider.id, files: scan?.result.files.length, totalBytes: tree?.bytes,
      speed, disk: diskResult, crash: crashResult, logins, download: dlSummary, log: logs,
    };
    navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    log('Report copied to clipboard');
  }

  const biggest = downloadable.reduce((m, f) => Math.max(m, f.size ?? 0), 0);
  const fastest = speed?.reduce((m, r) => Math.max(m, r.bytesPerSec ?? 0), 0) ?? 0;
  const destReady = dest && destPermission === 'granted';

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5 px-4 py-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Get-Drive</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">Milestone 1 — test tools for real links, your internet and your drives</p>
        </div>
        <Button kind="secondary" onClick={copyReport}>Copy test report</Button>
      </header>

      <Card step={1} title="Paste a share link">
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            data-testid="link-input"
            value={link}
            onChange={e => setLink(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && provider && runScan()}
            placeholder="https://drive.google.com/drive/folders/…  or  https://www.dropbox.com/scl/fo/…"
            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-brand dark:border-slate-700 dark:bg-slate-950"
          />
          <Button data-testid="scan" onClick={runScan} disabled={!provider || scanning}>{scanning ? 'Scanning…' : 'Scan folder'}</Button>
        </div>
        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
          {link && !provider ? 'Not recognised yet. Milestone 1 supports Google Drive and Dropbox folder links.'
            : provider ? `Detected: ${provider.label}` : 'Supported now: Google Drive, Dropbox. OneDrive, WeTransfer and TeraBox come next.'}
        </p>
        {scanning && <div className="mt-3"><Status tone="info">{scanMsg || 'Starting…'}</Status></div>}
        {scanError && (
          <div className="mt-3"><Status tone="bad">{scanError.message}{scanError.detail && <div className="mt-1 font-mono text-xs opacity-75">{scanError.detail}</div>}</Status></div>
        )}
        {scan && tree && (
          <div className="mt-4 flex flex-col gap-3" data-testid="scan-result">
            <div className="grid grid-cols-3 gap-3 text-center">
              <Stat label="Files" value={String(downloadable.length)} />
              <Stat label="Folders" value={String(scan.result.folders.length)} />
              <Stat label="Total size" value={formatBytes(tree.bytes)} />
            </div>
            {nativeDocs > 0 && <Status tone="warn">{nativeDocs} Google Docs/Sheets/Slides will be skipped (they aren't real files).</Status>}
            {tree.unknownSizes > 0 && <Status tone="warn">{tree.unknownSizes} files didn't report a size yet; they'll be checked when downloading.</Status>}
            <FolderTree root={tree} />
          </div>
        )}
      </Card>

      <Card step={2} title="Speed test on your internet" aside={speedRunning && <span className="text-sm text-slate-500">{speedRunning}</span>}>
        <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">
          Downloads the biggest file for {SPEED_TEST_SECONDS} seconds with 1, 4 and 6 parallel connections, so we can see how much parallel
          downloading helps with this service on your connection. Nothing is saved.
        </p>
        <Button data-testid="speed-test" onClick={runSpeedTest} disabled={!scan || !downloadable.length || !!speedRunning || !!dl}>Run speed test</Button>
        {speed && speed.length > 0 && biggest < 200 * 1024 * 1024 && (
          <div className="mt-3"><Status tone="warn">The biggest file here is only {formatBytes(biggest)}, so it finishes before the test can measure real speed. Use a link with a large video file for meaningful numbers.</Status></div>
        )}
        {speed && speed.length > 0 && (
          <div className="mt-4 flex flex-col gap-2" data-testid="speed-result">
            {speed.map(r => (
              <div key={r.connections} className="grid grid-cols-[8rem_1fr_7rem] items-center gap-3 text-sm">
                <span>{r.connections} connection{r.connections > 1 ? 's' : ''}</span>
                {r.error ? <span className="col-span-2 text-red-600">{r.error}</span> : (
                  <>
                    <ProgressBar value={(r.bytesPerSec ?? 0) / (fastest || 1)} />
                    <span className="text-right tabular-nums">{formatSpeed(r.bytesPerSec ?? 0)}</span>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card step={3} title="Where to save">
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={pickDest} kind={dest ? 'secondary' : 'primary'}>{dest ? 'Change folder' : 'Choose folder (e.g. external drive)'}</Button>
          {dest && <span className="text-sm">📁 <b>{dest.name}</b></span>}
          {dest && destPermission !== 'granted' && <Button onClick={regrant}>Allow access again</Button>}
        </div>
        {destReady && (
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
              <h3 className="mb-1 text-sm font-semibold">Disk speed</h3>
              <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">Writes 1 GB to the computer's drive, copies it to this folder, then deletes both.</p>
              <Button kind="secondary" onClick={runDiskTest} disabled={!!diskRunning}>Test disk speed</Button>
              {diskResult && (
                <div className="mt-3 text-sm">
                  Computer drive: <b>{formatSpeed(diskResult.stagingBytesPerSec)}</b><br />
                  This folder: <b>{formatSpeed(diskResult.destBytesPerSec)}</b>
                </div>
              )}
            </div>
            <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
              <h3 className="mb-1 text-sm font-semibold">Crash test</h3>
              {!crashPending && !crashResult && (
                <>
                  <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">Checks what survives if Chrome or the PC dies mid-download.</p>
                  <Button kind="secondary" onClick={startCrashTest} disabled={!!diskRunning}>Start crash test</Button>
                </>
              )}
              {crashPending && (
                <div className="flex flex-col gap-2 text-sm">
                  <Status tone="warn">
                    Now force-quit Chrome: press <b>Ctrl+Shift+Esc</b>, select <b>Google Chrome</b>, click <b>End task</b>.
                    Then reopen Chrome, click the Get-Drive icon, and press the button below.
                  </Status>
                  <Button onClick={checkCrashTest}>Check crash test result</Button>
                </div>
              )}
              {crashResult && (
                <div className="flex flex-col gap-1 text-sm">
                  <div>Written straight to the folder: <b>{formatBytes(crashResult.destBytes ?? 0)}</b> of {crashResult.sizeMB} MB survived</div>
                  <div>Written to staging (Get-Drive's method): <b>{formatBytes(crashResult.stagingBytes ?? 0)}</b> of {crashResult.sizeMB} MB survived</div>
                </div>
              )}
            </div>
          </div>
        )}
      </Card>

      <Card step={4} title="Download everything (test run)">
        <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">
          Downloads every file into <b>{dest?.name ?? 'your folder'}</b> with the same folder structure. Files already there with the same size are
          skipped, so you can stop and start again. (Resuming half-finished files after a restart comes in milestone 2.)
        </p>
        <div className="flex gap-2">
          <Button data-testid="download-all" onClick={downloadAll} disabled={!scan || !destReady || !!dl || !!speedRunning}>
            Download {downloadable.length || ''} files
          </Button>
          {dl && <Button kind="danger" onClick={() => { cancelDl.current = true; }}>Stop after this file</Button>}
        </div>
        {dl && (
          <div className="mt-4 flex flex-col gap-3">
            <ProgressBar
              value={(dl.bytesDone + (dl.phase === 'Downloading' ? dl.fileDone : 0)) / (dl.bytesTotal || 1)}
              label={(() => {
                const done = dl.bytesDone + (dl.phase === 'Downloading' ? dl.fileDone : 0);
                const rate = done / ((Date.now() - dl.startedAt) / 1000);
                return `${formatBytes(done)} of ${formatBytes(dl.bytesTotal)} · ${formatSpeed(rate)} · about ${formatDuration((dl.bytesTotal - done) / (rate || 1))} left`;
              })()}
            />
            <ProgressBar value={dl.fileDone / (dl.fileSize || 1)} label={`File ${dl.index + 1} of ${dl.total} · ${dl.phase}: ${dl.name}`} />
          </div>
        )}
        {dlSummary && (
          <div className="mt-4" data-testid="download-summary">
            <Status tone={dlSummary.failed.length ? 'warn' : 'ok'}>
              {dlSummary.done} saved, {dlSummary.skipped} already there, {dlSummary.failed.length} failed — {formatBytes(dlSummary.bytes)} in {formatDuration(dlSummary.secs)}
              {dlSummary.failed.map(f => <div key={f.path} className="mt-1 text-xs">✗ {f.path}: {f.error}</div>)}
            </Status>
          </div>
        )}
      </Card>

      <Card step={5} title="Login check">
        <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">Public links work without signing in. Being signed in helps with private shares and Google's download limits.</p>
        <Button kind="secondary" onClick={checkLogins}>Check logins</Button>
        {logins && (
          <div className="mt-3 flex flex-col gap-2">
            {logins.map(l => <Status key={l.service} tone={l.state === 'ok' ? 'ok' : l.state === 'none' ? 'info' : 'bad'}><b>{l.service}:</b> {l.detail}</Status>)}
          </div>
        )}
      </Card>

      <details className="text-sm">
        <summary className="cursor-pointer text-slate-500">Activity log ({logs.length})</summary>
        <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">
          {logs.map(l => `${l.t}  ${l.msg}`).join('\n')}
        </pre>
      </details>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-100 py-3 dark:bg-slate-800">
      <div className="text-lg font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-slate-500 dark:text-slate-400">{label}</div>
    </div>
  );
}
