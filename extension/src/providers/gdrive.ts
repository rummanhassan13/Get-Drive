// Google Drive — no API key, no OAuth app.
//  - Listing: https://drive.google.com/embeddedfolderview?id=<folderId> (public HTML view of a
//    folder, used by gdown). Returns names/ids but no sizes; we recurse into subfolders.
//  - Download: https://drive.usercontent.google.com/download?id=<id>&export=download&confirm=t
//    Supports HTTP Range (verified). Sizes come from a 1-byte Range probe (Content-Range).
//  - Requests carry the user's Google cookies, so folders shared to their account also work
//    and Drive's "too many downloads" limit is less likely.
import {
  decodeHtmlEntities, mapLimit, ProviderError, type Provider, type RemoteFile, type ResolvedFile, type ScanResult,
} from './types';

const FOLDER_RE = /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/|embeddedfolderview\?(?:.*&)?id=)([\w-]{10,})/;
const FILE_RE = /(?:drive\.google\.com\/(?:file\/d\/|open\?(?:.*&)?id=|uc\?(?:.*&)?id=)|drive\.usercontent\.google\.com\/download\?(?:.*&)?id=)([\w-]{10,})/;

export function parseDriveLink(url: string): { kind: 'folder' | 'file'; id: string; resourceKey?: string } | null {
  const resourceKey = /[?&]resourcekey=([\w-]+)/.exec(url)?.[1];
  const folder = FOLDER_RE.exec(url);
  if (folder) return { kind: 'folder', id: folder[1], resourceKey };
  const file = FILE_RE.exec(url);
  if (file) return { kind: 'file', id: file[1], resourceKey };
  return null;
}

export interface EmbeddedEntry { id: string; name: string; type: 'folder' | 'file' | 'google-native' }

/** Parses the HTML of embeddedfolderview. Pure function (unit-tested against saved pages). */
export function parseEmbeddedFolder(html: string): { title: string; entries: EmbeddedEntry[] } | null {
  if (!html.includes('flip-entries') && !html.includes('flip-empty')) return null;
  const title = decodeHtmlEntities(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '').trim();
  const entries: EmbeddedEntry[] = [];
  const re = /<div class="flip-entry" id="entry-([\w-]+)"[\s\S]*?<a href="([^"]+)"[\s\S]*?<div class="flip-entry-title">([\s\S]*?)<\/div>/g;
  for (let m; (m = re.exec(html)); ) {
    const [, id, href, rawName] = m;
    const type = /\/folders\//.test(href) ? 'folder'
      : /docs\.google\.com\/(document|spreadsheets|presentation|forms|drawings)\//.test(href) ? 'google-native'
      : 'file';
    entries.push({ id, name: decodeHtmlEntities(rawName).trim(), type });
  }
  return { title, entries };
}

const downloadUrl = (id: string, resourceKey?: string) =>
  `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t` +
  (resourceKey ? `&resourcekey=${resourceKey}` : '');

/** Drive sometimes answers with an HTML page: virus-scan warning (big files) or quota error. */
export function parseDownloadInterstitial(html: string): { url?: string; error?: string } {
  if (/too many users have viewed or downloaded|quota exceeded/i.test(html)) {
    return { error: 'Google says this file was downloaded too many times recently (24-hour limit). Being signed in to Google often avoids this; otherwise retry later.' };
  }
  const form = /<form[^>]*id="download-form"[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/.exec(html);
  if (form) {
    const params = new URLSearchParams();
    for (const m of form[2].matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
      const name = /name="([^"]+)"/.exec(m[0])?.[1];
      const value = /value="([^"]*)"/.exec(m[0])?.[1] ?? '';
      if (name) params.set(name, decodeHtmlEntities(value));
    }
    return { url: `${decodeHtmlEntities(form[1])}?${params}` };
  }
  if (/accounts\.google\.com|ServiceLogin/.test(html)) {
    return { error: 'This file needs a Google sign-in. Sign in to Google in Chrome with an account that has access, then retry.' };
  }
  return { error: 'Google Drive returned a web page instead of the file.' };
}

export interface FetchLike { (input: string, init?: RequestInit): Promise<Response> }

export function createGDrive(fetchImpl: FetchLike = (u, i) => fetch(u, i)): Provider {
  const get = (url: string, init: RequestInit = {}) => fetchImpl(url, { credentials: 'include', ...init });

  async function listFolder(id: string, resourceKey?: string) {
    const url = `https://drive.google.com/embeddedfolderview?id=${id}` + (resourceKey ? `&resourcekey=${resourceKey}` : '');
    const res = await get(url);
    const html = await res.text();
    const parsed = res.ok ? parseEmbeddedFolder(html) : null;
    if (!parsed) {
      throw new ProviderError(
        'Could not open this Google Drive folder. Check it is shared ("Anyone with the link"), or sign in to Google in Chrome with an account that has access.',
        `HTTP ${res.status} for ${url}`,
      );
    }
    return parsed;
  }

  async function probe(id: string, resourceKey?: string): Promise<ResolvedFile> {
    let url = downloadUrl(id, resourceKey);
    for (let hop = 0; hop < 3; hop++) {
      const res = await get(url, { headers: { Range: 'bytes=0-0' } });
      const type = res.headers.get('Content-Type') || '';
      if (type.startsWith('text/html')) {
        const page = parseDownloadInterstitial(await res.text());
        if (page.url) { url = page.url; continue; }
        throw new ProviderError(page.error ?? 'Unexpected page from Google Drive');
      }
      res.body?.cancel().catch(() => {});
      const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
      if (res.status === 206 && total) return { url, size: Number(total) };
      if (res.status === 200) {
        const len = Number(res.headers.get('Content-Length'));
        if (len >= 0) return { url, size: len };
      }
      throw new ProviderError(`Google Drive download failed (HTTP ${res.status})`);
    }
    throw new ProviderError('Google Drive kept returning warning pages for this file');
  }

  return {
    id: 'gdrive',
    label: 'Google Drive',
    matches: url => parseDriveLink(url) !== null,

    async scan(shareUrl, onProgress): Promise<ScanResult> {
      const link = parseDriveLink(shareUrl);
      if (!link) throw new ProviderError('Not a Google Drive link');
      if (link.kind === 'file') {
        const r = await probe(link.id, link.resourceKey);
        return { title: 'Google Drive file', folders: [], files: [{ remoteId: link.id, relPath: link.id, size: r.size, kind: 'file' }] };
      }
      const files: RemoteFile[] = [];
      const folders: string[] = [];
      const root = await listFolder(link.id, link.resourceKey);
      // Breadth-first, a few folders at a time.
      let level: { path: string; entries: EmbeddedEntry[] }[] = [{ path: '', entries: root.entries }];
      while (level.length) {
        const next: { id: string; path: string }[] = [];
        for (const { path, entries } of level) {
          for (const e of entries) {
            const p = path ? `${path}/${e.name}` : e.name;
            if (e.type === 'folder') { folders.push(p); next.push({ id: e.id, path: p }); }
            else files.push({ remoteId: e.id, relPath: p, kind: e.type === 'google-native' ? 'google-native' : 'file' });
          }
        }
        onProgress?.({ folders: folders.length, files: files.length, message: 'Listing folders…' });
        level = await mapLimit(next, 4, async f => ({ path: f.path, entries: (await listFolder(f.id, link.resourceKey)).entries }));
      }
      // Sizes: 1-byte probes, 8 at a time.
      let sized = 0;
      await mapLimit(files.filter(f => f.kind === 'file'), 8, async f => {
        try { f.size = (await probe(f.remoteId, link.resourceKey)).size; } catch { /* reported at download time */ }
        onProgress?.({ folders: folders.length, files: files.length, message: `Reading file sizes… ${++sized}` });
      });
      return { title: root.title || 'Google Drive folder', files, folders };
    },

    resolve(file, shareUrl) {
      return probe(file.remoteId, parseDriveLink(shareUrl)?.resourceKey);
    },
  };
}
