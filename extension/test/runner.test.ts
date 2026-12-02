import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { bytesDone, type Segment } from '../src/engine/segmented';
import { JobRunner, type RunnerDest, type RunnerEngine } from '../src/jobs/runner';
import { DexieJobStore, MemoryJobStore } from '../src/jobs/store';
import { stagingKey, type Job, type JobFile, type JobStore } from '../src/jobs/types';

const MB = 1024 * 1024;
const tick = () => new Promise(r => setTimeout(r, 1));

class FakeEngine implements RunnerEngine {
  staged = new Map<string, number>();
  downloadStarts: { key: string; from: number }[] = [];
  completions = new Map<string, number>();
  concurrent = 0;
  maxConcurrent = 0;
  alwaysFail = new Set<string>();
  copyError: Error | null = null;
  free = Number.MAX_SAFE_INTEGER;
  private aborted = new Set<string>();
  constructor(public dest: FakeDest, public chunk = 1 * MB) {}

  async download(args: { key: string; size: number; segments?: Segment[] }, hooks: { onCheckpoint(s: Segment[]): void }) {
    const { key, size } = args;
    this.aborted.delete(key);
    let pos = args.segments ? bytesDone(args.segments) : 0;
    if (!args.segments) this.staged.set(key, 0);
    this.downloadStarts.push({ key, from: pos });
    this.concurrent++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      if (this.alwaysFail.has(key)) { await tick(); throw new Error('HTTP 500'); }
      while (pos < size) {
        await tick();
        if (this.aborted.has(key)) return { completed: false, aborted: true };
        pos = Math.min(size, pos + this.chunk);
        this.staged.set(key, pos);
        hooks.onCheckpoint([{ start: 0, pos, end: size }]);
      }
      if (size === 0) this.staged.set(key, 0);
      this.completions.set(key, (this.completions.get(key) ?? 0) + 1);
      return { completed: true, aborted: false };
    } finally { this.concurrent--; }
  }
  async cancel(key: string) { this.aborted.add(key); }
  async copy(key: string, relPath: string) {
    await tick();
    if (this.copyError) throw this.copyError;
    this.dest.files.set(relPath, this.staged.get(key)!);
    this.staged.delete(key);
  }
  async cancelCopy() {}
  async stagedSize(key: string) { return this.staged.get(key) ?? -1; }
  async deleteStaged(key: string) { this.staged.delete(key); }
  async freeBytes() { return this.free; }
}

class FakeDest implements RunnerDest {
  files = new Map<string, number>();
  folders = new Set<string>();
  unplugged = false;
  async existsWithSize(p: string, size: number) { return this.files.get(p) === size; }
  async ensureFolders(folders: string[]) {
    if (this.unplugged) throw new Error('NotFoundError');
    folders.forEach(f => this.folders.add(f));
  }
}

const SIZES: Record<string, number> = {
  a: 10 * MB, b: 3 * MB, c: 25 * MB, d: 0, e: 7 * MB, f: 12 * MB, g: 1 * MB,
};
const provider = { resolve: async (file: { remoteId: string }) => ({ url: `u/${file.remoteId}`, size: SIZES[file.remoteId] }) };

async function makeJob(store: JobStore, ids = Object.keys(SIZES)): Promise<{ job: Job; files: JobFile[] }> {
  const job: Job = {
    id: 'J1', provider: 'gdrive', shareUrl: 'share', title: 'Wedding', createdAt: 1, dest: null, destName: 'E:',
    folders: ['Haldi', 'Empty'], status: 'paused', totalFiles: ids.length, totalBytes: ids.reduce((s, i) => s + SIZES[i], 0),
  };
  const files: JobFile[] = ids.map((id, index) => ({
    id: `J1:${index}`, jobId: 'J1', index, remote: { remoteId: id, relPath: `Haldi/${id}.mp4`, kind: 'file', size: SIZES[id] },
    localPath: `Haldi/${id}.mp4`, size: SIZES[id], status: 'queued', bytesDone: 0, attempts: 0,
  }));
  await store.createJob(job, files);
  return { job, files };
}

const fastSettings = { retryDelaysMs: [0, 1, 1, 1, 1], checkpointPersistMs: 0, stagingReserveBytes: 0 };

describe('JobRunner', () => {
  it('downloads every file into the destination, a few at a time', async () => {
    const store = new MemoryJobStore();
    await makeJob(store);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    const status = await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run();
    expect(status).toBe('completed');
    for (const id of Object.keys(SIZES)) expect(dest.files.get(`Haldi/${id}.mp4`)).toBe(SIZES[id]);
    expect([...dest.folders]).toEqual(['Haldi', 'Empty']);
    expect(engine.maxConcurrent).toBeGreaterThan(1);
    expect(engine.maxConcurrent).toBeLessThanOrEqual(3);
    expect(engine.staged.size).toBe(0); // staging cleaned up
    expect((await store.getJob('J1'))!.status).toBe('completed');
  });

  it('pauses and resumes partly-downloaded files from where they stopped', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['c']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    const runner = new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings });
    const done = runner.run();
    while ((engine.staged.get('job-J1-0') ?? 0) < 8 * MB) await tick();
    runner.pause();
    expect(await done).toBe('paused');
    const saved = (await store.listFiles('J1'))[0];
    expect(saved.status).toBe('queued');
    expect(saved.bytesDone).toBeGreaterThanOrEqual(8 * MB);

    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect(engine.downloadStarts.map(s => s.from)).toEqual([0, saved.bytesDone]);
    expect(engine.completions.get('job-J1-0')).toBe(1);
    expect(dest.files.get('Haldi/c.mp4')).toBe(SIZES.c);
  });

  it('recovers after a crash: half-done download continues, finished-but-uncopied file is not re-downloaded', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a', 'b', 'e']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    // State as a killed browser would leave it:
    engine.staged.set('job-J1-0', 4 * MB);
    await store.updateFile('J1:0', { status: 'downloading', bytesDone: 4 * MB, segments: [{ start: 0, pos: 4 * MB, end: SIZES.a }] });
    engine.staged.set('job-J1-1', SIZES.b);
    await store.updateFile('J1:1', { status: 'copying', bytesDone: SIZES.b });
    await store.updateJob('J1', { status: 'running' });

    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect(engine.downloadStarts.find(s => s.key === 'job-J1-0')!.from).toBe(4 * MB);
    expect(engine.downloadStarts.some(s => s.key === 'job-J1-1')).toBe(false);
    expect(dest.files.size).toBe(3);
  });

  it('restarts a file from zero if its partial data vanished from staging', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    await store.updateFile('J1:0', { status: 'downloading', bytesDone: 4 * MB, segments: [{ start: 0, pos: 4 * MB, end: SIZES.a }] });
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect(engine.downloadStarts[0].from).toBe(0);
  });

  it('skips files already in the destination with the same size', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a', 'b']);
    const dest = new FakeDest();
    dest.files.set('Haldi/a.mp4', SIZES.a);
    dest.files.set('Haldi/b.mp4', 123); // different size → download again
    const engine = new FakeEngine(dest);
    await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run();
    expect(engine.downloadStarts.map(s => s.key)).toEqual(['job-J1-1']);
    expect((await store.listFiles('J1')).map(f => f.status)).toEqual(['skipped', 'done']);
  });

  it('retries a failing file, then reports it without blocking the rest', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a', 'b', 'g']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    engine.alwaysFail.add('job-J1-1');
    const runner = new JobRunner(store, 'J1', { engine, dest, provider, settings: { ...fastSettings, maxAttempts: 3 } });
    expect(await runner.run()).toBe('needs-attention');
    const files = await store.listFiles('J1');
    expect(files.map(f => f.status)).toEqual(['done', 'failed', 'done']);
    expect(files[1].attempts).toBe(3);
    expect(files[1].error).toMatch(/500/);
    expect((await store.getJob('J1'))!.message).toMatch(/1 file couldn't/);
  });

  it('pauses with a clear message when the drive disappears, keeping downloaded data', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['b', 'g']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    engine.copyError = new Error('NotFoundError: drive gone');
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('needs-attention');
    expect((await store.getJob('J1'))!.message).toMatch(/Check the drive is connected/);
    expect([...engine.staged.keys()].length).toBeGreaterThan(0);

    engine.copyError = null; // drive plugged back in
    const before = engine.completions.size;
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect(dest.files.size).toBe(2);
    expect(engine.completions.size).toBe(2);
    expect(before).toBeGreaterThan(0);
  });

  it('does not start a job when the drive is not connected', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a']);
    const dest = new FakeDest();
    dest.unplugged = true;
    const engine = new FakeEngine(dest);
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('needs-attention');
    expect(engine.downloadStarts).toEqual([]);
  });

  it('limits parallel downloads when the computer drive is low on space', async () => {
    const store = new MemoryJobStore();
    await makeJob(store, ['a', 'c', 'f']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    engine.free = 30 * MB; // fits one big file in flight, not two
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect(engine.maxConcurrent).toBe(1);
  });

  it('works with the real IndexedDB store', async () => {
    const store = new DexieJobStore('test-' + Math.random());
    await makeJob(store, ['a', 'b']);
    const dest = new FakeDest();
    const engine = new FakeEngine(dest);
    expect(await new JobRunner(store, 'J1', { engine, dest, provider, settings: fastSettings }).run()).toBe('completed');
    expect((await store.listFiles('J1')).map(f => f.status)).toEqual(['done', 'done']);
    expect(stagingKey({ jobId: 'J1', index: 1 })).toBe('job-J1-1');
  });
});
