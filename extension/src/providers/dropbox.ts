// Dropbox shared folders — no app token.
//  - Listing: POST https://www.dropbox.com/list_shared_link_folder_entries (the endpoint the
//    Dropbox web page uses), with the "t" CSRF cookie and an Origin of www.dropbox.com.
//    Each response pairs `entries[i]` with `share_tokens[i]`; subfolders are listed with the
//    same link_key, the subfolder's secureHash and a longer sub_path. Paged via voucher.
//    (Format confirmed against cyberdrop-dl's maintained crawler.)
//  - Download: the entry's view URL with dl=1 redirects to *.dl.dropboxusercontent.com, which
//    supports Range. That direct URL is temporary, so it is re-resolved when it expires.
//  - Never use the whole-folder zip (dl=1 on the folder): it fails above 250 GB / 10,000 files
//    and cannot resume.
import { ProviderError, type Provider, type RemoteFile, type ResolvedFile, type ScanResult } from './types';

const FOLDER_RE = /dropbox\.com\/scl\/fo\/([\w-]+)\/([\w-]+)/;

export function parseDropboxLink(url: string): { linkKey: string; secureHash: string; rlkey?: string } | null {
  const m = FOLDER_RE.exec(url);
  if (!m) return null;
  return { linkKey: m[1], secureHash: m[2], rlkey: /[?&]rlkey=([\w-]+)/.exec(url)?.[1] };
}

interface ListResponse {
  folder?: { filename?: string };
  entries: { filename: string; is_dir: boolean; href: string; bytes?: number }[];
  share_tokens: { secureHash?: string }[];
  has_more_entries: boolean;
  next_request_voucher?: string;
}

export interface DropboxDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Reads a www.dropbox.com cookie (chrome.cookies in the extension). */
  getCookie: (name: string) => Promise<string | undefined>;
}

export function withDl1(href: string): string {
  const u = new URL(href);
  u.searchParams.set('dl', '1');
  return u.toString();
}

export function createDropbox(deps: DropboxDeps): Provider {
  const get = (url: string, init: RequestInit = {}) => deps.fetch(url, { credentials: 'include', ...init });

  async function csrfToken(): Promise<string> {
    let t = await deps.getCookie('t');
    if (!t) {
      // Any page load sets it.
      await get('https://www.dropbox.com/', { method: 'HEAD' }).catch(() => {});
      t = await deps.getCookie('t');
    }
    if (!t) throw new ProviderError('Could not get a Dropbox session token. Open dropbox.com once in this browser and retry.');
    return t;
  }

  async function* pages(t: string, linkKey: string, secureHash: string, rlkey: string, subPath: string) {
    const form = new URLSearchParams({
      is_xhr: 'true', t, sub_path: subPath, link_key: linkKey, secure_hash: secureHash, rlkey, link_type: 's',
    });
    for (;;) {
      const res = await get('https://www.dropbox.com/list_shared_link_folder_entries', { method: 'POST', body: form });
      const text = await res.text();
      let json: ListResponse;
      try { json = JSON.parse(text); } catch {
        throw new ProviderError('Dropbox refused to list this folder. Check the link is complete (it must include rlkey=…).',
          `HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      yield json;
      if (!json.has_more_entries || !json.next_request_voucher) return;
      form.set('voucher', json.next_request_voucher);
    }
  }

  async function probe(href: string): Promise<ResolvedFile> {
    const res = await get(withDl1(href), { headers: { Range: 'bytes=0-0' } });
    res.body?.cancel().catch(() => {});
    const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
    if (res.status === 206 && total) return { url: res.url, size: Number(total) };
    if (res.status === 200 && res.headers.get('Content-Length')) return { url: res.url, size: Number(res.headers.get('Content-Length')) };
    if (res.status === 429 || res.status === 509) {
      throw new ProviderError("This Dropbox link hit its daily download limit (set by the sharer's plan). It resets within 24 hours.");
    }
    throw new ProviderError(`Dropbox download failed (HTTP ${res.status})`);
  }

  return {
    id: 'dropbox',
    label: 'Dropbox',
    matches: url => parseDropboxLink(url) !== null,

    async scan(shareUrl, onProgress): Promise<ScanResult> {
      let link = parseDropboxLink(shareUrl);
      if (!link) throw new ProviderError('Not a Dropbox shared-folder link (expected dropbox.com/scl/fo/…)');
      if (!link.rlkey) {
        const res = await get(shareUrl);
        link = parseDropboxLink(res.url) ?? link;
        if (!link.rlkey) throw new ProviderError('This Dropbox link is missing its access key (rlkey=…). Copy the full link again.');
      }
      const { linkKey, rlkey } = link;
      const t = await csrfToken();
      const files: RemoteFile[] = [];
      const folders: string[] = [];
      let title = 'Dropbox folder';

      const walk = async (secureHash: string, subPath: string, relDir: string) => {
        for await (const page of pages(t, linkKey, secureHash, rlkey!, subPath)) {
          if (!subPath && page.folder?.filename) title = page.folder.filename;
          page.entries.forEach((e, i) => {
            const rel = relDir ? `${relDir}/${e.filename}` : e.filename;
            if (e.is_dir) {
              folders.push(rel);
              const hash = page.share_tokens[i]?.secureHash;
              if (!hash) throw new ProviderError('Unexpected Dropbox response (missing subfolder token)');
              pendingDirs.push(() => walk(hash, `${subPath}/${e.filename}`, rel));
            } else {
              files.push({ remoteId: e.href, relPath: rel, size: e.bytes, kind: 'file' });
            }
          });
          onProgress?.({ folders: folders.length, files: files.length, message: 'Listing folders…' });
        }
      };
      const pendingDirs: (() => Promise<void>)[] = [];
      await walk(link.secureHash, '', '');
      while (pendingDirs.length) await Promise.all(pendingDirs.splice(0, 4).map(f => f()));
      return { title, files, folders };
    },

    resolve(file) {
      return probe(file.remoteId);
    },
  };
}
