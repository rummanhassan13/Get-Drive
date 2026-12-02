// Page-side glue: one place that owns the job store, the engine worker and the running job,
// and connects them to Chrome (keep-awake, toolbar badge, notifications, crash recovery).
import { EngineClient } from '../engine/engineClient';
import { destFileSize, ensureDestFolders } from '../engine/staging';
import { findProvider, type Provider, type ScanResult } from '../providers';
import { buildJob } from './create';
import { JobRunner, type JobProgress, type RunnerEngine } from './runner';
import { DexieJobStore } from './store';
import { stagingKey, type Job } from './types';

const ACTIVE_KEY = 'activeJobId';

function engineFor(client: EngineClient, dest: FileSystemDirectoryHandle): RunnerEngine {
  return {
    download: async (args, hooks) => {
      const r = await client.call('download', args, {
        onEvent: e => { if (e.kind === 'checkpoint') hooks.onCheckpoint(e.segments); },
        refreshUrl: hooks.refreshUrl,
      });
      return { completed: r.completed, aborted: r.aborted };
    },
    cancel: async key => { await client.call('cancel', { key }); },
    copy: async (key, relPath, onProgress) => {
      await client.call('copyToDest', { key, dest, relPath, deleteAfter: true }, {
        onEvent: e => { if (e.kind === 'copy-progress') onProgress(e.copied); },
      });
    },
    cancelCopy: async key => { await client.call('cancel', { key: `copy:${key}` }); },
    stagedSize: key => client.call('stagedSize', { key }),
    deleteStaged: async key => { await client.call('deleteStaging', { key }); },
    freeBytes: () => client.call('freeBytes'),
  };
}

export class JobController {
  readonly store = new DexieJobStore();
  readonly engine = new EngineClient();
  private runner: JobRunner | null = null;
  private listeners = new Set<() => void>();
  private lastBadge = 0;

  constructor(private providers: Provider[]) {}

  subscribe(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() {
    this.listeners.forEach(l => l());
    if (Date.now() - this.lastBadge > 2000) { this.lastBadge = Date.now(); void this.updateBadge(); }
  }

  get runningJobId() { return this.runner?.jobId ?? null; }
  progress(): JobProgress | null { return this.runner?.progress() ?? null; }

  async createJob(scan: ScanResult, provider: Provider, shareUrl: string, dest: FileSystemDirectoryHandle): Promise<string> {
    const { job, files } = buildJob(scan, { provider: provider.id, shareUrl, dest, destName: dest.name });
    await this.store.createJob(job, files);
    this.emit();
    return job.id;
  }

  /** Must be called from a click when the folder permission needs re-granting. */
  async ensurePermission(job: Job, interactive: boolean): Promise<boolean> {
    const dest = job.dest as FileSystemDirectoryHandle;
    if ((await dest.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
    return interactive && (await dest.requestPermission({ mode: 'readwrite' })) === 'granted';
  }

  async start(jobId: string): Promise<void> {
    if (this.runner) throw new Error('Another download is already running. Pause it first.');
    const job = await this.store.getJob(jobId);
    if (!job) return;
    const provider = this.providers.find(p => p.id === job.provider) ?? findProvider(this.providers, job.shareUrl);
    if (!provider) throw new Error(`No connector for ${job.provider}`);
    const dest = job.dest as FileSystemDirectoryHandle;
    const runner = new JobRunner(this.store, jobId, {
      engine: engineFor(this.engine, dest),
      provider,
      dest: {
        existsWithSize: async (p, size) => (await destFileSize(dest, p)) === size,
        ensureFolders: folders => ensureDestFolders(dest, folders),
      },
      onChange: () => this.emit(),
    });
    // Only one dashboard tab may run downloads, or two tabs could write the same files.
    let releaseLock!: () => void;
    const locked = await new Promise<boolean>(resolve => {
      navigator.locks.request('get-drive-runner', { ifAvailable: true }, lock => {
        if (!lock) { resolve(false); return; }
        resolve(true);
        return new Promise<void>(r => { releaseLock = r; });
      });
    });
    if (!locked) throw new Error('Get-Drive is already downloading in another tab. Use that tab, or close it first.');
    this.runner = runner;
    await chrome.storage.local.set({ [ACTIVE_KEY]: jobId });
    chrome.power.requestKeepAwake('system');
    this.emit();
    try {
      const status = await runner.run();
      if (status !== 'paused') await chrome.storage.local.remove(ACTIVE_KEY);
      const finished = await this.store.getJob(jobId);
      if (status === 'completed') this.notify('Download complete', `${finished?.title}: all files saved to ${finished?.destName}.`);
      if (status === 'needs-attention') this.notify('Download needs attention', finished?.message ?? '');
    } finally {
      chrome.power.releaseKeepAwake();
      releaseLock();
      this.runner = null;
      await chrome.action.setBadgeText({ text: '' });
      this.emit();
    }
  }

  pause() {
    this.runner?.pause();
    void chrome.storage.local.remove(ACTIVE_KEY);
  }

  async retryFailed(jobId: string) {
    for (const f of await this.store.listFiles(jobId)) {
      if (f.status === 'failed') await this.store.updateFile(f.id, { status: 'queued', attempts: 0, error: undefined, retryAt: undefined });
    }
    this.emit();
  }

  async deleteJob(jobId: string) {
    if (this.runner?.jobId === jobId) return;
    for (const f of await this.store.listFiles(jobId)) {
      if (f.status !== 'done' && f.status !== 'skipped') await this.engine.call('deleteStaging', { key: stagingKey(f) });
    }
    await this.store.deleteJob(jobId);
    this.emit();
  }

  /** Job that was running when Chrome closed or crashed, if any. */
  async interruptedJob(): Promise<Job | undefined> {
    const { [ACTIVE_KEY]: id } = await chrome.storage.local.get(ACTIVE_KEY);
    const job = id ? await this.store.getJob(id as string) : undefined;
    return job && !this.runner ? job : undefined;
  }

  private async updateBadge() {
    const p = this.progress();
    if (!p || !p.totalBytes) return;
    await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    await chrome.action.setBadgeText({ text: `${Math.floor((p.bytesDone / p.totalBytes) * 100)}%` });
  }

  private notify(title: string, message: string) {
    chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('/icon/128.png'), title, message });
  }
}
