import { PathAllocator, sanitizePath } from '../lib/paths';
import type { ProviderId, ScanResult } from '../providers/types';
import type { Job, JobFile } from './types';

/** Turns a scan into a saved job: every real file gets a unique, Windows-safe local path. */
export function buildJob(
  scan: ScanResult,
  opts: { provider: ProviderId; shareUrl: string; dest: unknown; destName: string; id?: string; now?: number },
): { job: Job; files: JobFile[] } {
  const id = opts.id ?? crypto.randomUUID();
  const alloc = new PathAllocator();
  const files: JobFile[] = scan.files
    .filter(f => f.kind === 'file')
    .map((remote, index) => ({
      id: `${id}:${index}`, jobId: id, index, remote,
      localPath: alloc.allocate(remote.relPath),
      size: remote.size, status: 'queued', bytesDone: 0, attempts: 0,
    }));
  const job: Job = {
    id, provider: opts.provider, shareUrl: opts.shareUrl, title: scan.title, createdAt: opts.now ?? Date.now(),
    dest: opts.dest, destName: opts.destName,
    folders: [...new Set(scan.folders.map(sanitizePath).filter(Boolean))],
    status: 'paused', totalFiles: files.length, totalBytes: files.reduce((s, f) => s + (f.size ?? 0), 0),
  };
  return { job, files };
}
