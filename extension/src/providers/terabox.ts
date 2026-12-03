// TeraBox — uses the user's own signed-in TeraBox session (no API key). TeraBox only hands out
// download links to signed-in accounts, so the user signs in once at terabox.com in Chrome.
//  - Share page (www.<domain>/sharing/link?surl=…) sets session cookies and carries `jsToken`.
//  - /api/shorturlinfo?shorturl=1<surl> → shareid, uk, sign, timestamp.
//  - /share/list?shorturl=<surl>&root=1 | &dir=<path> (paged) → items; for signed-in users each
//    file item carries `dlink` (valid ~8 h). Fallback: /share/download?fid_list=[fs_id].
//  - dlink (with the login cookie) redirects to a signed CDN URL that supports Range.
// Note the quirk: /s/1AbC… means surl "AbC…"; shorturlinfo wants "1AbC…", share/list wants "AbC…".
// Free accounts are speed-limited by TeraBox's servers; Get-Drive does not try to bypass that.
import { ProviderError, type Provider, type RemoteFile, type ResolvedFile, type ScanResult } from './types';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Domains TeraBox serves shares from (they all accept any share id). */
export const TERABOX_DOMAINS = [
  'terabox.com', '1024tera.com', 'terabox.app', '1024terabox.com', 'teraboxapp.com', 'freeterabox.com',
  'terasharelink.com', 'teraboxlink.com', 'teraboxshare.com', 'terafileshare.com', '4funbox.com', 'mirrobox.com',
  'nephobox.com', 'momerybox.com', 'tibibox.com', 'gibibox.com', 'terabox.fun',
];
/** Where a signed-in session is most likely; checked in this order. */
const LOGIN_DOMAINS = ['terabox.com', '1024tera.com', 'terabox.app', '1024terabox.com', 'teraboxapp.com', 'freeterabox.com'];

const HOST_RE = new RegExp(`^https?://(?:[\\w-]+\\.)*(?:${TERABOX_DOMAINS.map(d => d.replace(/\./g, '\\.')).join('|')})/`, 'i');
const Q = 'app_id=250528&web=1&channel=dubox&clienttype=0';
const DLINK_TTL_MS = 6 * 3600_000;

export function parseTeraBoxLink(url: string): { surl: string } | null {
  const u = url.trim();
  if (!HOST_RE.test(u)) return null;
  const s = /\/s\/1([\w-]+)/.exec(u)?.[1] ?? /[?&]surl=([\w-]+)/.exec(u)?.[1];
  return s ? { surl: s } : null;
}

export function extractJsToken(html: string): string | undefined {
  return /fn%28%22([0-9A-Fa-f]+)%22%29/.exec(html)?.[1];
}

interface Item { fs_id: string | number; server_filename: string; isdir: string | number; size?: string | number; path: string; dlink?: string }
interface Session { base: string; jsToken: string; info: { shareid: string | number; uk: string | number; sign: string; timestamp: string | number } }

export interface TeraBoxDeps {
  fetch: FetchLike;
  /** Reads a cookie (chrome.cookies in the extension). */
  getCookie: (url: string, name: string) => Promise<string | undefined>;
}

function errnoMessage(errno: number): string {
  switch (errno) {
    case -9: return 'This TeraBox share has a password. Open the link in Chrome, enter the code, then click Scan again.';
    case -6: case 31045: return 'TeraBox says you are not signed in. Sign in at terabox.com in Chrome, then try again.';
    case 105: case 2: case 140: return 'This TeraBox link is invalid or has been removed. Ask the client to share it again.';
    case -62: case 400210: case 400141: case 400310: case 460030: case 4000023: case 450016:
      return 'TeraBox wants a human check. Open the link in Chrome, complete the check, then click Scan again.';
    default: return `TeraBox refused the request (error ${errno}).`;
  }
}

export function createTeraBox(deps: TeraBoxDeps): Provider {
  const sessions = new Map<string, Promise<Session>>();
  const dlinks = new Map<string, { url: string; at: number }>();
  const get = (url: string, init: RequestInit = {}) => deps.fetch(url, { credentials: 'include', ...init });

  async function json<T>(url: string): Promise<T> {
    const res = await get(url, { headers: { Accept: 'application/json' } });
    const j = await res.json().catch(() => null) as (T & { errno?: number }) | null;
    if (!j) throw new ProviderError(`TeraBox gave an unexpected answer (HTTP ${res.status}).`);
    if (j.errno) throw new ProviderError(errnoMessage(j.errno), `errno ${j.errno}`);
    return j;
  }

  async function loginBase(): Promise<string> {
    for (const d of LOGIN_DOMAINS) {
      if (await deps.getCookie(`https://www.${d}/`, 'ndus')) return `https://www.${d}`;
    }
    throw new ProviderError('TeraBox only allows downloads for signed-in users. Sign in at terabox.com in Chrome (a free account works), then click Scan again.');
  }

  function session(surl: string, fresh = false): Promise<Session> {
    let p = fresh ? undefined : sessions.get(surl);
    if (!p) {
      p = (async () => {
        const base = await loginBase();
        const page = await get(`${base}/sharing/link?surl=${surl}`);
        const jsToken = extractJsToken(await page.text()) ?? '';
        const info = await json<Session['info'] & { errno?: number }>(`${base}/api/shorturlinfo?${Q}&jsToken=${jsToken}&dp-logid=&shorturl=1${surl}&root=1`);
        return { base, jsToken, info };
      })();
      p.catch(() => sessions.delete(surl));
      sessions.set(surl, p);
    }
    return p;
  }

  async function* list(s: Session, surl: string, dir: string) {
    const num = 100;
    for (let page = 1; ; page++) {
      const where = dir ? `dir=${encodeURIComponent(dir)}` : 'root=1';
      const j = await json<{ list?: Item[] }>(`${s.base}/share/list?${Q}&jsToken=${s.jsToken}&dp-logid=&page=${page}&num=${num}&by=name&order=asc&site_referer=&shorturl=${surl}&${where}`);
      const items = j.list ?? [];
      for (const it of items) {
        if (it.dlink) dlinks.set(String(it.fs_id), { url: it.dlink, at: Date.now() });
        yield it;
      }
      if (items.length < num) return;
    }
  }

  async function freshDlink(surl: string, fsId: string, dir: string): Promise<string> {
    const cached = dlinks.get(fsId);
    if (cached && Date.now() - cached.at < DLINK_TTL_MS) return cached.url;
    const s = await session(surl, true);
    for await (const it of list(s, surl, dir)) if (String(it.fs_id) === fsId && it.dlink) return it.dlink;
    const { shareid, uk, sign, timestamp } = s.info;
    const j = await json<{ dlink?: string; list?: { dlink?: string }[] }>(
      `${s.base}/share/download?${Q}&product=share&nozip=0&dp-logid=&jsToken=${s.jsToken}&uk=${uk}&sign=${sign}` +
      `&shareid=${shareid}&primaryid=${shareid}&timestamp=${timestamp}&fid_list=${encodeURIComponent(`[${fsId}]`)}`);
    const d = j.dlink ?? j.list?.[0]?.dlink;
    if (!d) throw new ProviderError(errnoMessage(-6));
    return d;
  }

  return {
    id: 'terabox',
    label: 'TeraBox',
    matches: url => parseTeraBoxLink(url) !== null,

    async scan(shareUrl, onProgress): Promise<ScanResult> {
      const link = parseTeraBoxLink(shareUrl);
      if (!link) throw new ProviderError('Not a TeraBox share link (expected …/s/1… or …?surl=…).');
      onProgress?.({ folders: 0, files: 0, message: 'Opening share…' });
      const s = await session(link.surl, true);
      const files: RemoteFile[] = [];
      const folders: string[] = [];
      let queue: { dir: string; rel: string }[] = [{ dir: '', rel: '' }];
      const rootNames: Item[] = [];
      while (queue.length) {
        const batch = queue.splice(0, 3);
        const found = await Promise.all(batch.map(async ({ dir, rel: relDir }) => {
          const sub: typeof queue = [];
          for await (const it of list(s, link.surl, dir)) {
            if (!dir) rootNames.push(it);
            const rel = relDir ? `${relDir}/${it.server_filename}` : it.server_filename;
            if (Number(it.isdir) === 1) { folders.push(rel); sub.push({ dir: it.path, rel }); }
            else files.push({ remoteId: `${it.fs_id}|${dir}`, relPath: rel, size: it.size === undefined ? undefined : Number(it.size), kind: 'file' });
          }
          onProgress?.({ folders: folders.length, files: files.length, message: 'Listing folders…' });
          return sub;
        }));
        queue = queue.concat(found.flat());
      }
      if (!files.length) throw new ProviderError('This TeraBox share has no files.');
      const title = rootNames.length === 1 ? rootNames[0].server_filename : 'TeraBox share';
      return { title, files, folders };
    },

    async resolve(file, shareUrl): Promise<ResolvedFile> {
      const link = parseTeraBoxLink(shareUrl);
      if (!link) throw new ProviderError('Not a TeraBox share link.');
      const sep = file.remoteId.indexOf('|');
      const fsId = file.remoteId.slice(0, sep);
      const dir = file.remoteId.slice(sep + 1);
      let dlink = await freshDlink(link.surl, fsId, dir);
      for (let attempt = 0; ; attempt++) {
        const res = await get(dlink, { headers: { Range: 'bytes=0-0' } });
        const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
        if (res.status === 206 && total) { res.body?.cancel().catch(() => {}); return { url: res.url || dlink, size: Number(total) }; }
        const isFile = !/json|text|html/i.test(res.headers.get('Content-Type') || '');
        if (res.status === 200 && isFile && res.headers.get('Content-Length')) {
          res.body?.cancel().catch(() => {});
          return { url: res.url || dlink, size: Number(res.headers.get('Content-Length')) };
        }
        const body = isFile ? (res.body?.cancel().catch(() => {}), '') : await res.text().catch(() => '');
        if (/31045/.test(body)) throw new ProviderError(errnoMessage(31045));
        if (attempt === 0 && (res.status === 403 || res.status === 404 || res.status === 410)) {
          dlinks.delete(fsId);
          dlink = await freshDlink(link.surl, fsId, dir);
          continue;
        }
        throw new ProviderError(`TeraBox download failed (HTTP ${res.status}).`);
      }
    },
  };
}
