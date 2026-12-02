import type { Segment } from '../engine/segmented';
import type { ProviderId, RemoteFile } from '../providers/types';

export type JobStatus = 'running' | 'paused' | 'completed' | 'needs-attention';

export interface Job {
  id: string;
  provider: ProviderId;
  shareUrl: string;
  title: string;
  createdAt: number;
  /** Folder chosen by the user (FileSystemDirectoryHandle in the extension). */
  dest: unknown;
  destName: string;
  folders: string[]; // local (sanitised) folder paths, including empty ones
  status: JobStatus;
  /** Why the job stopped, in plain words, when it needs the user. */
  message?: string;
  totalFiles: number;
  totalBytes: number;
  finishedAt?: number;
}

export type FileStatus =
  | 'queued'       // waiting (may already have partial data in staging: see segments)
  | 'downloading'
  | 'downloaded'   // complete in staging, waiting to be copied
  | 'copying'
  | 'done'
  | 'skipped'      // already in the destination with the same size
  | 'failed';

export interface JobFile {
  id: string;        // `${jobId}:${index}`
  jobId: string;
  index: number;
  remote: RemoteFile;
  localPath: string; // sanitised, de-duplicated path inside the destination
  size?: number;
  status: FileStatus;
  bytesDone: number;
  /** Byte ranges already written to staging (resume point). */
  segments?: Segment[];
  attempts: number;
  retryAt?: number;
  error?: string;
}

export interface JobStore {
  createJob(job: Job, files: JobFile[]): Promise<void>;
  getJob(id: string): Promise<Job | undefined>;
  listJobs(): Promise<Job[]>;
  updateJob(id: string, patch: Partial<Job>): Promise<void>;
  deleteJob(id: string): Promise<void>;
  listFiles(jobId: string): Promise<JobFile[]>;
  updateFile(id: string, patch: Partial<JobFile>): Promise<void>;
}

export const stagingKey = (f: Pick<JobFile, 'jobId' | 'index'>) => `job-${f.jobId}-${f.index}`;
