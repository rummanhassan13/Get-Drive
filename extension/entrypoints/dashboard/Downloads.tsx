import { useCallback, useEffect, useMemo, useState } from 'react';
import type { JobController } from '../../src/jobs/controller';
import type { JobProgress } from '../../src/jobs/runner';
import type { FileStatus, Job, JobFile } from '../../src/jobs/types';
import { formatBytes, formatDuration, formatSpeed } from '../../src/lib/format';
import { kvGet, kvSet } from '../../src/lib/kv';
import { buildTree } from '../../src/lib/tree';
import { findProvider, installHeaderRules, type Provider, type ScanResult } from '../../src/providers';
import { Button, Card, FolderTree, ProgressBar, Status } from '../../src/ui/components';
import { useSpeed, useThrottledSubscription } from '../../src/ui/hooks';

const STATUS_LABEL: Record<Job['status'], string> = {
  running: 'Downloading', paused: 'Paused', completed: 'Completed', 'needs-attention': 'Needs attention',
};
const STATUS_TONE: Record<Job['status'], string> = {
  running: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200',
  paused: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
  completed: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200',
  'needs-attention': 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
};

function summarize(files: JobFile[]): JobProgress {
  const counts = { queued: 0, downloading: 0, downloaded: 0, copying: 0, done: 0, skipped: 0, failed: 0 } as Record<FileStatus, number>;
  let bytesDone = 0, totalBytes = 0;
  for (const f of files) {
    counts[f.status]++;
    totalBytes += f.size ?? 0;
    bytesDone += ['done', 'skipped', 'downloaded', 'copying'].includes(f.status) ? f.size ?? 0 : f.bytesDone;
  }
  return { status: 'paused', counts, bytesDone, totalBytes, active: [] };
}

export function Downloads({ controller, providers, initialLink }: { controller: JobController; providers: Provider[]; initialLink: string }) {
  const subscribe = useCallback((fn: () => void) => controller.subscribe(fn), [controller]);
  useThrottledSubscription(subscribe, 400);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [interrupted, setInterrupted] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadJobs = useCallback(async () => setJobs(await controller.store.listJobs()), [controller]);
  useEffect(() => {
    // Progress events arrive many times a second; re-read the job list at most once a second.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = controller.subscribe(() => {
      timer ??= setTimeout(() => { timer = null; void reloadJobs(); }, 1000);
    });
    return () => { unsubscribe(); if (timer) clearTimeout(timer); };
  }, [controller, reloadJobs]);
  useEffect(() => {
    (async () => {
      await reloadJobs();
      // Chrome closed or crashed mid-download: carry on by itself if the folder is still allowed.
      const job = await controller.interruptedJob();
      if (!job) return;
      setSelected(job.id);
      if (await controller.ensurePermission(job, false)) void start(job);
      else setInterrupted(job);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (controller.runningJobId) { e.preventDefault(); } };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [controller]);

  async function start(job: Job, interactive = false) {
    setError(null);
    setInterrupted(null);
    if (!(await controller.ensurePermission(job, interactive))) {
      setError(`Get-Drive needs permission to write to "${job.destName}". Press Resume and choose "Allow".`);
      return;
    }
    controller.start(job.id).catch(e => setError(e.message));
  }

  const selectedJob = jobs.find(j => j.id === selected) ?? null;

  return (
    <div className="flex flex-col gap-5">
      {interrupted && (
        <Status tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>“{interrupted.title}” was interrupted (Chrome closed or the PC restarted). Nothing is lost.</span>
            <Button onClick={() => start(interrupted, true)}>Resume download</Button>
          </div>
        </Status>
      )}
      {error && <Status tone="bad">{error}</Status>}

      <NewDownload controller={controller} providers={providers} initialLink={initialLink}
        onCreated={async job => { setSelected(job.id); await reloadJobs(); void start(job); }} busy={!!controller.runningJobId} />

      {jobs.length > 0 && (
        <Card title="Downloads">
          <div className="flex flex-col divide-y divide-slate-200 dark:divide-slate-800">
            {jobs.map(job => (
              <JobRow key={job.id} job={job} controller={controller} open={selected === job.id}
                onToggle={() => setSelected(selected === job.id ? null : job.id)}
                onResume={() => start(job, true)} />
            ))}
          </div>
        </Card>
      )}
      {selectedJob === null && jobs.length === 0 && (
        <p className="text-center text-sm text-slate-500">Downloads you start will appear here, with their progress saved even if Chrome closes.</p>
      )}
    </div>
  );
}

function NewDownload({ controller, providers, initialLink, onCreated, busy }: {
  controller: JobController; providers: Provider[]; initialLink: string; onCreated: (job: Job) => void; busy: boolean;
}) {
  const [link, setLink] = useState(initialLink);
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState('');
  const [scan, setScan] = useState<{ provider: Provider; result: ScanResult; link: string } | null>(null);
  const [scanError, setScanError] = useState<{ message: string; detail?: string } | null>(null);
  const [dest, setDest] = useState<FileSystemDirectoryHandle | null>(null);
  const provider = useMemo(() => findProvider(providers, link), [providers, link]);
  const tree = useMemo(() => (scan ? buildTree(scan.result.title, scan.result.folders, scan.result.files) : null), [scan]);
  const files = scan?.result.files.filter(f => f.kind === 'file') ?? [];
  const docs = (scan?.result.files.length ?? 0) - files.length;

  // Toolbar button / right-click on another page while the dashboard is already open.
  useEffect(() => {
    const onMsg = (m: { type?: string; link?: string }) => { if (m.type === 'add-link' && m.link) setLink(m.link); };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, []);

  useEffect(() => {
    kvGet<FileSystemDirectoryHandle>('dest').then(h => h && setDest(h));
    if (initialLink && findProvider(providers, initialLink)) void runScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runScan() {
    const p = findProvider(providers, link);
    if (!p) return;
    setScanning(true); setScanError(null); setScan(null);
    try {
      if (p.id === 'dropbox') await installHeaderRules();
      const result = await p.scan(link.trim(), pr => setScanMsg(`${pr.message ?? ''} ${pr.folders} folders, ${pr.files} files`));
      setScan({ provider: p, result, link: link.trim() });
    } catch (e: any) {
      setScanError({ message: e.message, detail: e.detail });
    } finally { setScanning(false); setScanMsg(''); }
  }

  async function pickDest() {
    try {
      const h = await window.showDirectoryPicker({ id: 'get-drive-dest', mode: 'readwrite' });
      setDest(h);
      await kvSet('dest', h);
    } catch { /* cancelled */ }
  }

  async function startDownload() {
    if (!scan || !dest) return;
    if ((await dest.queryPermission({ mode: 'readwrite' })) !== 'granted' &&
        (await dest.requestPermission({ mode: 'readwrite' })) !== 'granted') return;
    const id = await controller.createJob(scan.result, scan.provider, scan.link, dest);
    const job = await controller.store.getJob(id);
    setScan(null); setLink('');
    if (job) onCreated(job);
  }

  return (
    <Card title="New download">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          data-testid="link-input"
          value={link}
          onChange={e => setLink(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && provider && runScan()}
          placeholder="Paste a Google Drive, Dropbox, OneDrive, WeTransfer or TeraBox link"
          className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-brand dark:border-slate-700 dark:bg-slate-950"
        />
        <Button data-testid="scan" onClick={runScan} disabled={!provider || scanning}>{scanning ? 'Scanning…' : 'Scan folder'}</Button>
      </div>
      <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
        {link && !provider ? 'This link isn’t supported yet. Supported: Google Drive, Dropbox, OneDrive / SharePoint, WeTransfer and TeraBox share links.'
          : provider ? `Detected: ${provider.label}` : 'OneDrive, WeTransfer and TeraBox are coming next.'}
      </p>
      {scanning && <div className="mt-3"><Status tone="info">{scanMsg || 'Starting…'}</Status></div>}
      {scanError && <div className="mt-3"><Status tone="bad">{scanError.message}{scanError.detail && <div className="mt-1 font-mono text-xs opacity-75">{scanError.detail}</div>}</Status></div>}

      {scan && tree && (
        <div className="mt-4 flex flex-col gap-3" data-testid="scan-result">
          <div className="grid grid-cols-3 gap-3 text-center">
            <Stat label="Files" value={String(files.length)} />
            <Stat label="Folders" value={String(scan.result.folders.length)} />
            <Stat label="Total size" value={formatBytes(tree.bytes)} />
          </div>
          {docs > 0 && <Status tone="warn">{docs} Google Docs/Sheets/Slides will be skipped (they aren't real files).</Status>}
          <FolderTree root={tree} />
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
            <span className="text-sm">Save to:</span>
            {dest && <span className="text-sm font-semibold">📁 {dest.name}</span>}
            <Button kind="secondary" onClick={pickDest}>{dest ? 'Change folder' : 'Choose folder (e.g. external drive)'}</Button>
            <div className="flex-1" />
            <Button data-testid="start-download" onClick={startDownload} disabled={!dest || !files.length || busy}>
              {busy ? 'Another download is running' : `Start download (${formatBytes(tree.bytes)})`}
            </Button>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            A folder named after each top-level item is created inside the chosen folder, matching the share exactly. Tip: create a folder for the client (e.g. “Sharma Wedding”) on the drive and choose that.
          </p>
        </div>
      )}
    </Card>
  );
}

function JobRow({ job, controller, open, onToggle, onResume }: {
  job: Job; controller: JobController; open: boolean; onToggle: () => void; onResume: () => void;
}) {
  const running = controller.runningJobId === job.id;
  const [files, setFiles] = useState<JobFile[] | null>(null);
  const live = running ? controller.progress() : null;

  // Saved state for jobs that aren't running (refreshed when the row opens or status changes).
  useEffect(() => {
    if (!running) controller.store.listFiles(job.id).then(setFiles);
  }, [controller, job.id, job.status, running, open]);

  const p = live ?? (files ? summarize(files) : null);
  const speed = useSpeed(p?.bytesDone, running);
  const status: Job['status'] = running ? 'running' : job.status === 'running' ? 'paused' : job.status;
  const pct = p && p.totalBytes ? p.bytesDone / p.totalBytes : 0;
  const remaining = p ? p.totalBytes - p.bytesDone : 0;
  const failed = files?.filter(f => f.status === 'failed') ?? [];

  return (
    <div className="py-3" data-testid="job-row">
      <button onClick={onToggle} className="flex w-full items-center gap-3 text-left">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium">{job.title}</span>
            <span data-testid="job-status" className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {job.totalFiles} files · {formatBytes(p?.totalBytes ?? job.totalBytes)} → 📁 {job.destName}
          </div>
        </div>
        <div className="w-40 shrink-0">
          <ProgressBar value={pct} label={`${Math.floor(pct * 100)}%${running && speed ? ` · ${formatSpeed(speed)}` : ''}`} />
        </div>
      </button>

      {open && p && (
        <div className="mt-3 flex flex-col gap-3 rounded-lg bg-slate-50 p-3 dark:bg-slate-950">
          {job.message && status !== 'running' && <Status tone="warn">{job.message}</Status>}
          <div className="text-sm">
            {formatBytes(p.bytesDone)} of {formatBytes(p.totalBytes)}
            {running && speed > 0 && <> · {formatSpeed(speed)} · about {formatDuration(remaining / speed)} left</>}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300" data-testid="job-counts">
            <span>✓ {p.counts.done} saved</span>
            {p.counts.skipped > 0 && <span>↷ {p.counts.skipped} already there</span>}
            <span>⇣ {p.counts.downloading} downloading</span>
            {(p.counts.downloaded + p.counts.copying) > 0 && <span>⇢ {p.counts.downloaded + p.counts.copying} copying to drive</span>}
            <span>… {p.counts.queued} waiting</span>
            {p.counts.failed > 0 && <span className="text-red-600">✗ {p.counts.failed} failed</span>}
          </div>
          {p.active.length > 0 && (
            <div className="flex flex-col gap-2">
              {p.active.map(a => (
                <ProgressBar key={a.id} value={a.bytesDone / (a.size || 1)}
                  label={`${a.phase === 'copying' ? 'Copying to drive' : 'Downloading'} · ${a.localPath} · ${formatBytes(a.bytesDone)} / ${formatBytes(a.size)}`} />
              ))}
            </div>
          )}
          {failed.length > 0 && !running && (
            <div className="text-xs">
              {failed.slice(0, 20).map(f => <div key={f.id} className="text-red-700 dark:text-red-300">✗ {f.localPath}: {f.error}</div>)}
              {failed.length > 20 && <div>…and {failed.length - 20} more</div>}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {running && <Button kind="secondary" data-testid="pause" onClick={() => controller.pause()}>Pause</Button>}
            {!running && status !== 'completed' && (
              <Button data-testid="resume" onClick={onResume} disabled={!!controller.runningJobId}>Resume</Button>
            )}
            {!running && failed.length > 0 && (
              <Button kind="secondary" onClick={async () => { await controller.retryFailed(job.id); onResume(); }} disabled={!!controller.runningJobId}>Retry failed</Button>
            )}
            {!running && (
              <Button kind="danger" onClick={() => { if (confirm(`Remove “${job.title}” from the list? Files already saved to ${job.destName} are kept.`)) void controller.deleteJob(job.id); }}>
                Remove
              </Button>
            )}
          </div>
        </div>
      )}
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
