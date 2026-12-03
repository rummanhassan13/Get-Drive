// WeTransfer — no account or API key.
//  - Links: we.tl/t-… redirects to wetransfer.com/downloads/<transferId>/<securityHash>, or
//    …/downloads/<transferId>/<recipientId>/<securityHash> for transfers sent by email.
//  - Listing: POST /api/v4/transfers/<id>/prepare-download {security_hash, recipient_id?} →
//    items with id, name, size. A name may contain "/" when a folder was uploaded.
//  - Download: POST /api/v4/transfers/<id>/download {intent: "single_file", file_ids: [id]} →
//    a short-lived signed direct_link, which is re-requested whenever it expires.
//    Never use intent "entire_transfer": that is one big zip that cannot resume.
//  - Free transfers expire after a few days; the scan says so clearly when that happens.
import { ProviderError, type Provider, type RemoteFile, type ResolvedFile, type ScanResult } from './types';

const API = 'https://wetransfer.com/api/v4/transfers';
const LONG_RE = /^https?:\/\/(?:[\w-]+\.)*wetransfer\.com\/downloads\/([\w-]+)\/(?:([\w-]+)\/)?([\w-]+)\/?(?:[?#]|$)/i;
const SHORT_RE = /^https?:\/\/(?:www\.)?we\.tl\/[\w-]+/i;

export interface WeTransferLink { transferId: string; securityHash: string; recipientId?: string }

export function parseWeTransferLink(url: string): WeTransferLink | null {
  const m = LONG_RE.exec(url.trim());
  if (!m) return null;
  return { transferId: m[1], securityHash: m[3], ...(m[2] ? { recipientId: m[2] } : {}) };
}

interface Item { id: string; name: string; size?: number; type?: string; item_type?: string; content_identifier?: string }
interface PrepareResponse {
  state?: string;
  display_name?: string;
  recommended_filename?: string;
  items?: Item[];
  files?: Item[];
  message?: string;
}

export interface WeTransferDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

export function createWeTransfer(deps: WeTransferDeps = { fetch: (u, i) => fetch(u, i) }): Provider {
  const links = new Map<string, Promise<WeTransferLink>>();

  /** Short links are resolved once per session; long links are parsed directly. */
  function linkFor(shareUrl: string): Promise<WeTransferLink> {
    const key = shareUrl.trim();
    let p = links.get(key);
    if (!p) {
      p = (async () => {
        const direct = parseWeTransferLink(key);
        if (direct) return direct;
        const res = await deps.fetch(key, { credentials: 'include' });
        res.body?.cancel().catch(() => {});
        const link = parseWeTransferLink(res.url);
        if (!link) throw new ProviderError('This WeTransfer link has expired or is not valid.', `Redirected to ${res.url}`);
        return link;
      })();
      p.catch(() => links.delete(key));
      links.set(key, p);
    }
    return p;
  }

  async function post<T>(path: string, body: object): Promise<{ status: number; json: T }> {
    const res = await deps.fetch(`${API}/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) as T };
    } catch {
      throw new ProviderError(`WeTransfer gave an unexpected answer (HTTP ${res.status}).`, text.slice(0, 200));
    }
  }

  const linkBody = (l: WeTransferLink) => ({ security_hash: l.securityHash, ...(l.recipientId ? { recipient_id: l.recipientId } : {}) });

  async function probe(url: string): Promise<ResolvedFile> {
    const res = await deps.fetch(url, { headers: { Range: 'bytes=0-0' } });
    res.body?.cancel().catch(() => {});
    const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
    if (res.status === 206 && total) return { url: res.url || url, size: Number(total) };
    if (res.status === 200 && res.headers.get('Content-Length')) return { url: res.url || url, size: Number(res.headers.get('Content-Length')) };
    throw new ProviderError(`WeTransfer download failed (HTTP ${res.status})`);
  }

  return {
    id: 'wetransfer',
    label: 'WeTransfer',
    matches: url => parseWeTransferLink(url) !== null || SHORT_RE.test(url.trim()),

    async scan(shareUrl, onProgress): Promise<ScanResult> {
      onProgress?.({ folders: 0, files: 0, message: 'Opening transfer…' });
      const link = await linkFor(shareUrl);
      const { status, json } = await post<PrepareResponse>(`${link.transferId}/prepare-download`, linkBody(link));
      if (status === 404 || status === 410) throw new ProviderError('This WeTransfer link has expired or was deleted. Ask the client to send it again.');
      if (status === 403 || status === 401) throw new ProviderError('WeTransfer refused access to this transfer. If it is password protected, open it in Chrome and enter the password first.');
      if (status >= 400) throw new ProviderError(`WeTransfer refused the request (HTTP ${status}).`, json.message);
      if (json.state && json.state !== 'downloadable') {
        throw new ProviderError(`This transfer can't be downloaded right now (WeTransfer says: ${json.state}).`);
      }

      const files: RemoteFile[] = [];
      const folders = new Set<string>();
      for (const it of json.items ?? json.files ?? []) {
        const kind = it.type ?? it.item_type ?? it.content_identifier ?? 'file';
        const rel = it.name.split('/').filter(Boolean).join('/');
        if (!rel) continue;
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
        if (kind === 'folder') { folders.add(rel); continue; }
        files.push({ remoteId: it.id, relPath: rel, size: it.size, kind: 'file' });
      }
      if (!files.length) throw new ProviderError('This transfer has no files.');
      onProgress?.({ folders: folders.size, files: files.length });

      const title = json.display_name?.trim()
        || json.recommended_filename?.replace(/\.zip$/i, '').trim()
        || 'WeTransfer';
      return { title, files, folders: [...folders] };
    },

    async resolve(file, shareUrl): Promise<ResolvedFile> {
      const link = await linkFor(shareUrl);
      const { status, json } = await post<{ direct_link?: string; message?: string }>(`${link.transferId}/download`, {
        intent: 'single_file', file_ids: [file.remoteId], ...linkBody(link),
      });
      if (status === 404 || status === 410) throw new ProviderError('This WeTransfer link has expired or was deleted. Ask the client to send it again.');
      if (!json.direct_link) throw new ProviderError(`WeTransfer did not return a download link (HTTP ${status}).`, json.message);
      return probe(json.direct_link);
    },
  };
}
