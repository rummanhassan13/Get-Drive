// OneDrive (personal) and OneDrive for Business / SharePoint — no app registration.
//
// Personal (1drv.ms, onedrive.live.com) — what OneDrive's own web viewer does for anonymous visitors:
//  - Token: POST https://api-badgerp.svc.ms/v1.0/token (AppId header + the web viewer's app id)
//    → a "Badger" token valid for days. Sent as `Authorization: Badger <token>`.
//  - Listing: GET my.microsoftpersonalcontent.com/_api/v2.0/shares/u!<base64url(link)>/driveitem,
//    then /drives/<driveId>/items/<id>/children (paged via @odata.nextLink).
//  - Download: /drives/<driveId>/items/<id> gives a pre-signed @content.downloadUrl (Range OK).
//
// Business / SharePoint (*.sharepoint.com):
//  - Opening an "Anyone" link sets a guest FedAuth cookie and redirects to a page whose `id=`
//    parameter is the folder's server path. Signed-in users already have the cookie.
//  - Listing: GET <web>/_api/web/GetFolderByServerRelativePath(decodedurl='…')?$expand=Folders,Files
//  - Download: <web>/_layouts/15/download.aspx?UniqueId=<id> with the cookie (Range OK).
//
// All of the above was checked live against public links (Dec 2026).
import { ProviderError, type Provider, type RemoteFile, type ResolvedFile, type ScanResult } from './types';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const BADGER = 'https://api-badgerp.svc.ms/v1.0/token';
const PERSONAL_API = 'https://my.microsoftpersonalcontent.com/_api/v2.0';
const WEB_VIEWER = { appIdHeader: '1141147648', appId: '5cbed6ac-a083-4e14-b191-b4ba07653de2' };

const PERSONAL_RE = /^https?:\/\/(?:1drv\.ms|(?:www\.)?onedrive\.live\.com)\//i;
const SHAREPOINT_RE = /^https?:\/\/[\w-]+\.sharepoint\.com\//i;

/** OneDrive "share id": u! + unpadded base64url of the share URL (Microsoft's documented scheme). */
export function encodeShareUrl(url: string): string {
  const redeem = /[?&]redeem=([\w-]+)/.exec(url)?.[1];
  if (redeem) return `u!${redeem}`;
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(url.trim())));
  return `u!${b64.replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-')}`;
}

/** From the page a SharePoint link lands on: the site ("web") URL and the folder's server path. */
export function sharePointTarget(finalUrl: string): { web: string; folder: string } | null {
  const u = new URL(finalUrl);
  let folder = u.searchParams.get('id');
  if (!folder) {
    // ":f:/r/…" links land directly on the folder path.
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, '');
    if (/\/(?:personal|sites|teams)\/[^/]+\/[^/]+/.test(path) && !/\/_layouts\/|\.aspx$/i.test(path)) folder = path;
  }
  if (!folder) return null;
  const webPath = /^\/(?:personal|sites|teams)\/[^/]+/.exec(folder)?.[0] ?? '';
  return { web: u.origin + webPath, folder };
}

interface DriveItem {
  id: string;
  name: string;
  size?: number;
  folder?: { childCount?: number };
  file?: object;
  parentReference?: { driveId?: string };
  '@content.downloadUrl'?: string;
}

interface SpFolder {
  Name: string;
  Folders: { Name: string; ServerRelativeUrl: string }[];
  Files: { Name: string; Length: string | number; UniqueId: string }[];
}

export interface OneDriveDeps { fetch: FetchLike }

export function createOneDrive(deps: OneDriveDeps = { fetch: (u, i) => fetch(u, i) }): Provider {
  // ---------- personal ----------
  let token: Promise<string> | null = null;
  const getToken = (fresh = false) => {
    if (!token || fresh) {
      token = (async () => {
        const res = await deps.fetch(BADGER, {
          method: 'POST',
          headers: { AppId: WEB_VIEWER.appIdHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ appId: WEB_VIEWER.appId }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.token) throw new ProviderError(`Could not connect to OneDrive (HTTP ${res.status}).`);
        return j.token as string;
      })();
      token.catch(() => { token = null; });
    }
    return token;
  };

  async function api<T>(url: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await deps.fetch(url.startsWith('http') ? url : PERSONAL_API + url, {
        headers: { Authorization: `Badger ${await getToken(attempt > 0)}`, Prefer: 'autoredeem', Accept: 'application/json' },
      });
      if (res.status === 401 && attempt === 0) continue; // token expired → fetch a new one once
      const j = await res.json().catch(() => ({}));
      if (res.ok) return j as T;
      const code = j?.error?.code as string | undefined;
      if (res.status === 404 || code === 'itemNotFound') throw new ProviderError('This OneDrive link has expired or was removed. Ask the client to share it again.');
      if (res.status === 403 || res.status === 401) {
        throw new ProviderError('This OneDrive link isn’t public. Ask the client to share it with “Anyone with the link”.', code);
      }
      if (res.status === 429) throw new ProviderError('OneDrive is limiting requests right now. Try again in a few minutes.');
      throw new ProviderError(`OneDrive refused the request (HTTP ${res.status}).`, code);
    }
  }

  const SELECT = 'id,name,size,folder,file,parentReference';

  async function scanPersonal(shareUrl: string, onProgress?: Parameters<Provider['scan']>[1]): Promise<ScanResult> {
    const root = await api<DriveItem>(`/shares/${encodeShareUrl(shareUrl)}/driveitem?select=${SELECT}`);
    const driveId = root.parentReference?.driveId;
    if (!driveId) throw new ProviderError('Unexpected OneDrive response (no drive id).');
    const ref = (it: DriveItem) => `p|${it.parentReference?.driveId ?? driveId}|${it.id}`;
    if (root.file) return { title: root.name, folders: [], files: [{ remoteId: ref(root), relPath: root.name, size: root.size, kind: 'file' }] };

    const files: RemoteFile[] = [];
    const folders: string[] = [];
    let queue: { id: string; drive: string; rel: string }[] = [{ id: root.id, drive: driveId, rel: '' }];
    while (queue.length) {
      const batch = queue.splice(0, 4);
      const found = await Promise.all(batch.map(async dir => {
        const sub: typeof queue = [];
        let url: string | undefined = `/drives/${dir.drive}/items/${encodeURIComponent(dir.id)}/children?$top=200&select=${SELECT}`;
        while (url) {
          const page: { value: DriveItem[]; '@odata.nextLink'?: string } = await api(url);
          for (const it of page.value) {
            const rel = dir.rel ? `${dir.rel}/${it.name}` : it.name;
            if (it.folder) { folders.push(rel); sub.push({ id: it.id, drive: it.parentReference?.driveId ?? dir.drive, rel }); }
            else if (it.file) files.push({ remoteId: ref(it), relPath: rel, size: it.size, kind: 'file' });
          }
          onProgress?.({ folders: folders.length, files: files.length, message: 'Listing folders…' });
          url = page['@odata.nextLink'];
        }
        return sub;
      }));
      queue = queue.concat(found.flat());
    }
    return { title: root.name, files, folders };
  }

  // ---------- business / SharePoint ----------
  const sp = (url: string, init: RequestInit = {}) => deps.fetch(url, { credentials: 'include', ...init });

  async function spFolder(web: string, path: string): Promise<SpFolder> {
    const q = new URLSearchParams({
      $expand: 'Folders,Files',
      $select: 'Name,Folders/Name,Folders/ServerRelativeUrl,Files/Name,Files/Length,Files/UniqueId',
    });
    const res = await sp(`${web}/_api/web/GetFolderByServerRelativePath(decodedurl='${encodeURIComponent(path.replace(/'/g, "''"))}')?${q}`, {
      headers: { Accept: 'application/json;odata=nometadata' },
    });
    if (res.status === 401 || res.status === 403) throw new ProviderError('SharePoint refused access to this folder. Open the link in Chrome (sign in if asked), then try again.');
    if (res.status === 429 || res.status === 503) throw new ProviderError('SharePoint is limiting requests right now. Try again in a few minutes.');
    if (!res.ok) throw new ProviderError(`SharePoint couldn’t list this folder (HTTP ${res.status}).`);
    return res.json();
  }

  async function scanBusiness(shareUrl: string, onProgress?: Parameters<Provider['scan']>[1]): Promise<ScanResult> {
    onProgress?.({ folders: 0, files: 0, message: 'Opening link…' });
    const res = await sp(shareUrl);
    const target = sharePointTarget(res.url);
    if (!target) {
      const html = await res.text().catch(() => '');
      if (/login\.microsoftonline\.com|login\.live\.com/.test(res.url)) throw new ProviderError('This link is only for signed-in people. Sign in to Microsoft in Chrome with the account it was shared with, then try again.');
      if (/txtPassword/.test(html)) throw new ProviderError('This link has a password. Open it in Chrome, enter the password, then click Scan again.');
      if (/expired/i.test(html) || res.status === 404) throw new ProviderError('This link has expired or was removed. Ask the client to share it again.');
      throw new ProviderError('This SharePoint / OneDrive for Business link isn’t a shared folder Get-Drive can open.', `HTTP ${res.status} ${res.url}`);
    }
    res.body?.cancel().catch(() => {});
    const { web, folder } = target;
    const libraryRoot = (p: string) => p.split('/').length === web.replace(/^https?:\/\/[^/]+/, '').split('/').length + 1;

    const files: RemoteFile[] = [];
    const folders: string[] = [];
    let title = folder.split('/').pop() || 'OneDrive';
    let queue = [{ path: folder, rel: '' }];
    while (queue.length) {
      const batch = queue.splice(0, 4);
      const found = await Promise.all(batch.map(async dir => {
        const f = await spFolder(web, dir.path);
        if (!dir.rel && f.Name) title = f.Name;
        const sub: typeof queue = [];
        for (const d of f.Folders) {
          if (d.Name === 'Forms' && libraryRoot(dir.path)) continue; // library's hidden system folder
          const rel = dir.rel ? `${dir.rel}/${d.Name}` : d.Name;
          folders.push(rel);
          sub.push({ path: d.ServerRelativeUrl, rel });
        }
        for (const x of f.Files) {
          files.push({ remoteId: `s|${web}|${x.UniqueId}`, relPath: dir.rel ? `${dir.rel}/${x.Name}` : x.Name, size: Number(x.Length), kind: 'file' });
        }
        onProgress?.({ folders: folders.length, files: files.length, message: 'Listing folders…' });
        return sub;
      }));
      queue = queue.concat(found.flat());
    }
    return { title, files, folders };
  }

  async function probe(url: string, init: RequestInit = {}): Promise<ResolvedFile> {
    const res = await deps.fetch(url, { ...init, headers: { Range: 'bytes=0-0' } });
    res.body?.cancel().catch(() => {});
    const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '')?.[1];
    if (res.status === 206 && total) return { url: res.url || url, size: Number(total) };
    if (res.status === 200 && res.headers.get('Content-Length')) return { url: res.url || url, size: Number(res.headers.get('Content-Length')) };
    if (res.status === 401 || res.status === 403) throw new ProviderError('Access to this file was refused. Open the share link in Chrome again, then click Retry.');
    throw new ProviderError(`OneDrive download failed (HTTP ${res.status})`);
  }

  return {
    id: 'onedrive',
    label: 'OneDrive',
    matches: url => PERSONAL_RE.test(url.trim()) || SHAREPOINT_RE.test(url.trim()),

    scan(shareUrl, onProgress) {
      return SHAREPOINT_RE.test(shareUrl.trim()) ? scanBusiness(shareUrl.trim(), onProgress) : scanPersonal(shareUrl.trim(), onProgress);
    },

    async resolve(file): Promise<ResolvedFile> {
      const [kind, a, b] = file.remoteId.split('|');
      if (kind === 's') return probe(`${a}/_layouts/15/download.aspx?UniqueId=${b}`, { credentials: 'include' });
      const it = await api<DriveItem>(`/drives/${a}/items/${encodeURIComponent(b)}`);
      const url = it['@content.downloadUrl'];
      if (!url) throw new ProviderError('OneDrive did not return a download link for this file.');
      if (typeof it.size === 'number') return { url, size: it.size };
      return probe(url);
    },
  };
}
