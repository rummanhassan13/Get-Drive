// Job persistence. Everything the scheduler knows is written here, so a crash, a closed tab
// or a reboot loses nothing but the last second of progress.
import Dexie, { type Table } from 'dexie';
import type { Job, JobFile, JobStore } from './types';

class GetDriveDB extends Dexie {
  jobs!: Table<Job, string>;
  files!: Table<JobFile, string>;
  constructor(name = 'get-drive') {
    super(name);
    this.version(1).stores({
      jobs: 'id, createdAt, status',
      files: 'id, jobId, [jobId+index]',
    });
  }
}

export class DexieJobStore implements JobStore {
  private db: GetDriveDB;
  constructor(name?: string) { this.db = new GetDriveDB(name); }

  async createJob(job: Job, files: JobFile[]) {
    await this.db.transaction('rw', this.db.jobs, this.db.files, async () => {
      await this.db.jobs.add(job);
      await this.db.files.bulkAdd(files);
    });
  }
  getJob(id: string) { return this.db.jobs.get(id); }
  async listJobs() { return (await this.db.jobs.orderBy('createdAt').reverse().toArray()); }
  async updateJob(id: string, patch: Partial<Job>) { await this.db.jobs.update(id, patch); }
  async deleteJob(id: string) {
    await this.db.transaction('rw', this.db.jobs, this.db.files, async () => {
      await this.db.files.where('jobId').equals(id).delete();
      await this.db.jobs.delete(id);
    });
  }
  listFiles(jobId: string) {
    return this.db.files.where('[jobId+index]').between([jobId, Dexie.minKey], [jobId, Dexie.maxKey]).toArray();
  }
  async updateFile(id: string, patch: Partial<JobFile>) { await this.db.files.update(id, patch); }
}

/** For tests. */
export class MemoryJobStore implements JobStore {
  jobs = new Map<string, Job>();
  files = new Map<string, JobFile>();
  async createJob(job: Job, files: JobFile[]) {
    this.jobs.set(job.id, structuredClone(job));
    for (const f of files) this.files.set(f.id, structuredClone(f));
  }
  async getJob(id: string) { const j = this.jobs.get(id); return j && structuredClone(j); }
  async listJobs() { return [...this.jobs.values()].map(j => structuredClone(j)).sort((a, b) => b.createdAt - a.createdAt); }
  async updateJob(id: string, patch: Partial<Job>) { const j = this.jobs.get(id); if (j) Object.assign(j, structuredClone(patch)); }
  async deleteJob(id: string) {
    this.jobs.delete(id);
    for (const [k, f] of this.files) if (f.jobId === id) this.files.delete(k);
  }
  async listFiles(jobId: string) {
    return [...this.files.values()].filter(f => f.jobId === jobId).sort((a, b) => a.index - b.index).map(f => structuredClone(f));
  }
  async updateFile(id: string, patch: Partial<JobFile>) { const f = this.files.get(id); if (f) Object.assign(f, structuredClone(patch)); }
}
