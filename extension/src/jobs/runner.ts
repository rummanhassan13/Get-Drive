// Job scheduler: turns a saved job into finished files on the user's drive.
//
//  - Up to `parallelFiles` files download at once (each with several connections).
//  - Finished files are copied to the destination one at a time *while* other files keep
//    downloading, so the copy step adds almost no time.
//  - Every state change and download checkpoint is saved, so a new runner on the same store
//    continues exactly where an interrupted one stopped (crash, closed tab, reboot).
//  - Staging space is guarded: new downloads only start if what's in flight fits on the
//    computer's drive.
//  - Problems with the destination (drive unplugged) pause the whole job with a clear message;
//    problems with one file are retried with back-off, then reported as failed.
import { bytesDone, type Segment } from '../engine/segmented';
import type { RemoteFile, ResolvedFile } from '../providers/types';
import { stagingKey, type FileStatus, type Job, type JobFile, type JobStatus, type JobStore } from './types';

export interface RunnerEngine {
  download(
    args: { key: string; url: string; size: number; connections: number; segments?: Segment[] },
    hooks: { onCheckpoint(segments: Segment[]): void; refreshUrl(): Promise<string> },
  ): Promise<{ completed: boolean; aborted: boolean }>;
  cancel(key: string): Promise<void>;
  /** Copies the staged file to relPath in the destination, then deletes it from staging. */
  copy(key: string, relPath: string, onProgress: (copied: number) => void): Promise<void>;
  cancelCopy(key: string): Promise<void>;
  /** Size of the staged file, or -1 if there is none. */
  stagedSize(key: string): Promise<number>;
  deleteStaged(key: string): Promise<void>;
  /** Free space for staging on the computer's drive. */
  freeBytes(): Promise<number>;
}

export interface RunnerDest {
  existsWithSize(relPath: string, size: number): Promise<boolean>;
  ensureFolders(folders: string[]): Promise<void>;
}

export interface RunnerProvider {
  resolve(file: RemoteFile, shareUrl: string): Promise<ResolvedFile>;
}

export interface RunnerSettings {
  parallelFiles: number;
  connectionsPerFile: number;
  /** Files smaller than this use a single connection. */
  smallFileBytes: number;
  maxAttempts: number;
  stagingReserveBytes: number;
  /** Back-off before retrying a failed file (ms), indexed by attempt number. */
  retryDelaysMs: number[];
  checkpointPersistMs: number;
}

export const DEFAULT_SETTINGS: RunnerSettings = {
  parallelFiles: 3,
  connectionsPerFile: 4,
  smallFileBytes: 16 * 1024 * 1024,
  maxAttempts: 5,
  stagingReserveBytes: 2 * 1024 * 1024 * 1024,
  retryDelaysMs: [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000],
  checkpointPersistMs: 1000,
};

export interface ActiveFile { id: string; localPath: string; phase: 'downloading' | 'copying'; bytesDone: number; size: number }

export interface JobProgress {
  status: JobStatus | 'starting';
  message?: string;
  counts: Record<FileStatus, number>;
  bytesDone: number;
  totalBytes: number;
  active: ActiveFile[];
}

const RESUMABLE: FileStatus[] = ['queued', 'downloading', 'downloaded', 'copying'];

export class JobRunner {
  private job!: Job;
  private files: JobFile[] = [];
  private downloads = new Map<string, Promise<void>>();
  private copyTask: Promise<void> | null = null;
  private copying: { id: string; copied: number } | null = null;
  private pausing = false;
  private pauseStatus: JobStatus = 'paused';
  private pauseMessage?: string;
  private dirty = false;
  private wakeUp: () => void = () => {};
  private writeChains = new Map<string, Promise<void>>();
  private lastCheckpointWrite = new Map<string, number>();
  private settings: RunnerSettings;
  private started = false;

  constructor(
    private store: JobStore,
    readonly jobId: string,
    private deps: {
      engine: RunnerEngine;
      dest: RunnerDest;
      provider: RunnerProvider;
      settings?: Partial<RunnerSettings>;
      now?: () => number;
      onChange?: () => void;
    },
  ) {
    this.settings = { ...DEFAULT_SETTINGS, ...deps.settings };
  }

  private now() { return this.deps.now?.() ?? Date.now(); }
  private changed() { this.deps.onChange?.(); }
  private wake() { this.dirty = true; this.wakeUp(); }

  /** Stop downloading; everything stays resumable. */
  pause(status: JobStatus = 'paused', message?: string) {
    if (this.pausing) return;
    this.pausing = true;
    this.pauseStatus = status;
    this.pauseMessage = message;
    for (const id of this.downloads.keys()) {
      const f = this.files.find(x => x.id === id);
      if (f) void this.deps.engine.cancel(stagingKey(f));
    }
    if (this.copying) {
      const f = this.files.find(x => x.id === this.copying!.id);
      if (f) void this.deps.engine.cancelCopy(stagingKey(f));
    }
    this.wake();
    this.changed();
  }

  progress(): JobProgress {
    const counts = { queued: 0, downloading: 0, downloaded: 0, copying: 0, done: 0, skipped: 0, failed: 0 } as Record<FileStatus, number>;
    let done = 0;
    const active: ActiveFile[] = [];
    for (const f of this.files) {
      counts[f.status]++;
      const size = f.size ?? 0;
      if (f.status === 'done' || f.status === 'skipped' || f.status === 'downloaded' || f.status === 'copying') done += size;
      else done += f.bytesDone;
      if (f.status === 'downloading') active.push({ id: f.id, localPath: f.localPath, phase: 'downloading', bytesDone: f.bytesDone, size });
      if (f.status === 'copying') active.push({ id: f.id, localPath: f.localPath, phase: 'copying', bytesDone: this.copying?.copied ?? 0, size });
    }
    return {
      status: this.job ? (this.started && !this.pausing ? 'running' : this.job.status) : 'starting',
      message: this.job?.message,
      counts,
      bytesDone: done,
      totalBytes: this.files.reduce((s, f) => s + (f.size ?? 0), 0),
      active,
    };
  }

  async run(): Promise<JobStatus> {
    const job = await this.store.getJob(this.jobId);
    if (!job) throw new Error(`Job ${this.jobId} not found`);
    this.job = job;
    this.files = await this.store.listFiles(this.jobId);
    this.started = true;
    await this.saveJob({ status: 'running', message: undefined });
    this.changed();

    try {
      await this.deps.dest.ensureFolders(this.job.folders);
    } catch (e) {
      return this.finish('needs-attention', `Can't open "${this.job.destName}" (${errorText(e)}). Connect the drive and press Resume.`);
    }
    await this.recover();
    await this.skipExisting();

    for (;;) {
      this.dirty = false;
      if (!this.pausing) {
        this.startCopyIfIdle();
        await this.startDownloads();
      }
      const busy = this.downloads.size > 0 || this.copyTask !== null;
      if (this.pausing && !busy) break;
      if (!busy && !this.files.some(f => RESUMABLE.includes(f.status))) break;
      if (this.dirty) continue;
      const nextRetry = Math.min(...this.files.filter(f => f.status === 'queued' && f.retryAt && f.retryAt > this.now()).map(f => f.retryAt!));
      await new Promise<void>(resolve => {
        this.wakeUp = resolve;
        if (Number.isFinite(nextRetry)) setTimeout(resolve, Math.max(10, nextRetry - this.now()));
      });
    }

    if (this.pausing) return this.finish(this.pauseStatus, this.pauseMessage);
    const failed = this.files.filter(f => f.status === 'failed').length;
    return failed
      ? this.finish('needs-attention', `${failed} file${failed > 1 ? 's' : ''} couldn't be downloaded. Press "Retry failed" to try again.`)
      : this.finish('completed');
  }

  /** Bring files left mid-way by a previous run back into a consistent state. */
  private async recover() {
    for (const f of this.files) {
      const key = stagingKey(f);
      if (f.status === 'downloading') f.status = 'queued';
      if (f.status === 'copying') f.status = 'downloaded';
      if (f.status === 'downloaded') {
        if ((await this.deps.engine.stagedSize(key)) !== f.size) Object.assign(f, { status: 'queued', segments: undefined, bytesDone: 0 });
      } else if (f.status === 'queued' && f.segments) {
        if ((await this.deps.engine.stagedSize(key)) < 0) Object.assign(f, { segments: undefined, bytesDone: 0 });
      }
      f.retryAt = undefined;
      await this.saveFile(f);
    }
  }

  private async skipExisting() {
    for (const f of this.files) {
      if (f.status !== 'queued' || f.segments || f.size === undefined) continue;
      if (await this.deps.dest.existsWithSize(f.localPath, f.size).catch(() => false)) {
        Object.assign(f, { status: 'skipped', bytesDone: f.size });
        await this.saveFile(f);
      }
    }
    this.changed();
  }

  private pickNext(): JobFile | undefined {
    const now = this.now();
    const ready = this.files.filter(f => f.status === 'queued' && !this.downloads.has(f.id) && (!f.retryAt || f.retryAt <= now));
    return ready.find(f => f.segments) ?? ready[0]; // finish partial files first
  }

  private async fitsInStaging(f: JobFile): Promise<boolean> {
    const staged = this.files.some(x => x.status === 'downloaded' || x.status === 'copying');
    if (this.downloads.size === 0 && !staged) return true; // always allow progress
    const need = (x: JobFile) => Math.max(0, (x.size ?? 0) - x.bytesDone);
    const inFlight = this.files.filter(x => this.downloads.has(x.id)).reduce((s, x) => s + need(x), 0);
    return inFlight + need(f) + this.settings.stagingReserveBytes <= (await this.deps.engine.freeBytes());
  }

  private async startDownloads() {
    while (!this.pausing && this.downloads.size < this.settings.parallelFiles) {
      const f = this.pickNext();
      if (!f || !(await this.fitsInStaging(f))) return;
      this.downloads.set(f.id, this.download(f));
    }
  }

  private async download(f: JobFile) {
    const key = stagingKey(f);
    f.status = 'downloading';
    f.attempts++;
    f.retryAt = undefined;
    await this.saveFile(f);
    this.changed();
    try {
      const resolved = await this.deps.provider.resolve(f.remote, this.job.shareUrl);
      if (f.size !== undefined && f.size !== resolved.size) Object.assign(f, { segments: undefined, bytesDone: 0 }); // file changed in the cloud
      if (f.size !== resolved.size) { f.size = resolved.size; void this.saveJob({ totalBytes: this.progress().totalBytes }); }
      const result = await this.deps.engine.download(
        {
          key, url: resolved.url, size: resolved.size, segments: f.segments,
          connections: resolved.size < this.settings.smallFileBytes ? 1 : this.settings.connectionsPerFile,
        },
        {
          onCheckpoint: segments => {
            f.segments = segments;
            f.bytesDone = bytesDone(segments);
            const last = this.lastCheckpointWrite.get(f.id) ?? 0;
            if (this.now() - last >= this.settings.checkpointPersistMs) {
              this.lastCheckpointWrite.set(f.id, this.now());
              void this.saveFile(f);
            }
            this.changed();
          },
          refreshUrl: async () => (await this.deps.provider.resolve(f.remote, this.job.shareUrl)).url,
        },
      );
      if (result.aborted || !result.completed) {
        f.status = 'queued';
      } else {
        const staged = await this.deps.engine.stagedSize(key);
        if (staged !== resolved.size) {
          Object.assign(f, { segments: undefined, bytesDone: 0 });
          throw new Error(`Downloaded ${staged} bytes but the file is ${resolved.size} bytes`);
        }
        Object.assign(f, { status: 'downloaded', segments: undefined, bytesDone: resolved.size, attempts: 0, error: undefined });
      }
    } catch (e) {
      f.error = errorText(e);
      if (this.pausing) f.status = 'queued';
      else if (f.attempts < this.settings.maxAttempts) {
        f.status = 'queued';
        f.retryAt = this.now() + (this.settings.retryDelaysMs[f.attempts] ?? this.settings.retryDelaysMs.at(-1) ?? 60_000);
      } else f.status = 'failed';
    } finally {
      await this.saveFile(f);
      this.downloads.delete(f.id);
      this.wake();
      this.changed();
    }
  }

  private startCopyIfIdle() {
    if (this.copyTask || this.pausing) return;
    const f = this.files.find(x => x.status === 'downloaded');
    if (!f) return;
    this.copying = { id: f.id, copied: 0 };
    this.copyTask = (async () => {
      f.status = 'copying';
      await this.saveFile(f);
      this.changed();
      try {
        await this.deps.engine.copy(stagingKey(f), f.localPath, copied => { this.copying = { id: f.id, copied }; this.changed(); });
        f.status = 'done';
      } catch (e) {
        f.status = 'downloaded'; // stays safe in staging
        if (!this.pausing) {
          this.pause('needs-attention', `Couldn't save to "${this.job.destName}" (${errorText(e)}). Check the drive is connected, then press Resume.`);
        }
      } finally {
        await this.saveFile(f);
        this.copying = null;
        this.copyTask = null;
        this.wake();
        this.changed();
      }
    })();
  }

  private async finish(status: JobStatus, message?: string): Promise<JobStatus> {
    await Promise.all(this.writeChains.values());
    await this.saveJob({ status, message, ...(status === 'completed' ? { finishedAt: this.now() } : {}) });
    this.started = false;
    this.changed();
    return status;
  }

  private async saveJob(patch: Partial<Job>) {
    Object.assign(this.job, patch);
    await this.store.updateJob(this.jobId, patch);
  }

  /** Writes for one file are serialised so an older checkpoint never overwrites a newer state. */
  private saveFile(f: JobFile): Promise<void> {
    const patch: Partial<JobFile> = {
      status: f.status, bytesDone: f.bytesDone, segments: f.segments, attempts: f.attempts,
      retryAt: f.retryAt, error: f.error, size: f.size,
    };
    const prev = this.writeChains.get(f.id) ?? Promise.resolve();
    const next = prev.then(() => this.store.updateFile(f.id, patch)).catch(() => {});
    this.writeChains.set(f.id, next);
    return next;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
