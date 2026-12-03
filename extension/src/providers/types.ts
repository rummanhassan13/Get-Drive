export type ProviderId = 'gdrive' | 'dropbox' | 'wetransfer' | 'onedrive' | 'terabox' | 'testcloud';

export interface RemoteFile {
  /** Provider's id for the file (Drive file id, Dropbox file view URL, …). */
  remoteId: string;
  /** Path inside the shared folder, "/"-separated, as named in the cloud (not sanitised). */
  relPath: string;
  size?: number;
  /** Native Google Docs/Sheets/Slides have no downloadable bytes. */
  kind: 'file' | 'google-native';
}

export interface ScanResult {
  title: string;
  files: RemoteFile[];
  /** Every folder path, including empty ones, so the local tree matches exactly. */
  folders: string[];
}

export interface ScanProgress { folders: number; files: number; message?: string }

export interface ResolvedFile { url: string; size: number }

export interface Provider {
  id: ProviderId;
  label: string;
  matches(url: string): boolean;
  scan(shareUrl: string, onProgress?: (p: ScanProgress) => void): Promise<ScanResult>;
  /** Fresh direct download URL + exact size (also used to fill in unknown sizes). */
  resolve(file: RemoteFile, shareUrl: string): Promise<ResolvedFile>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly detail?: string) { super(message); }
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

export function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
