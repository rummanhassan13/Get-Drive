import { describe, expect, it } from 'vitest';
import { createOneDrive, encodeShareUrl, sharePointTarget } from '../src/providers/onedrive';

const json = (body: unknown, status = 200) => Response.json(body, { status });
const withUrl = (res: Response, url: string) => (Object.defineProperty(res, 'url', { value: url }), res);

describe('link helpers', () => {
  it('encodes share links like OneDrive does (u! + unpadded base64url)', () => {
    const link = 'https://1drv.ms/f/s!AgaP37NGYuEXhRfQxHRseR7eSxXo';
    const expected = 'u!' + Buffer.from(link).toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
    expect(encodeShareUrl(link)).toBe(expected);
    expect(encodeShareUrl('https://onedrive.live.com/?redeem=aHR0cHM6Ly8x&id=X')).toBe('u!aHR0cHM6Ly8x');
  });
  it('finds the site and folder a SharePoint link lands on', () => {
    expect(sharePointTarget('https://contoso.sharepoint.com/sites/Weddings/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2FWeddings%2FShared%20Documents%2FSharma&p=true&ga=1'))
      .toEqual({ web: 'https://contoso.sharepoint.com/sites/Weddings', folder: '/sites/Weddings/Shared Documents/Sharma' });
    expect(sharePointTarget('https://contoso-my.sharepoint.com/personal/ann_contoso_com/_layouts/15/onedrive.aspx?id=%2Fpersonal%2Fann%5Fcontoso%5Fcom%2FDocuments%2FRaw&ga=1'))
      .toEqual({ web: 'https://contoso-my.sharepoint.com/personal/ann_contoso_com', folder: '/personal/ann_contoso_com/Documents/Raw' });
    expect(sharePointTarget('https://contoso.sharepoint.com/sites/W/Shared%20Documents/Raw/Day%201?csf=1&web=1'))
      .toEqual({ web: 'https://contoso.sharepoint.com/sites/W', folder: '/sites/W/Shared Documents/Raw/Day 1' });
    expect(sharePointTarget('https://contoso.sharepoint.com/:f:/s/W/EabC?e=x')).toBeNull();
  });
  it('recognises personal and business links only', () => {
    const od = createOneDrive({ fetch: async () => json({}) });
    expect(od.matches('https://1drv.ms/f/c/0123abcd/EabC?e=x')).toBe(true);
    expect(od.matches('https://onedrive.live.com/?authkey=!A&id=B!1&cid=C')).toBe(true);
    expect(od.matches('https://contoso-my.sharepoint.com/:f:/g/personal/ann/EabC?e=x')).toBe(true);
    expect(od.matches('https://drive.google.com/drive/folders/x')).toBe(false);
  });
});

describe('OneDrive personal (mocked, shaped like live responses)', () => {
  it('walks folders across pages, refreshes an expired token and resolves download links', async () => {
    const calls: string[] = [];
    let tokens = 0;
    const B = 'https://my.microsoftpersonalcontent.com/_api/v2.0';
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.includes('api-badgerp')) return json({ authScheme: 'badger', token: `tok${++tokens}` });
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth === 'Badger tok1' && url.includes('/children') && !url.includes('skiptoken')) return json({ error: { code: 'unauthenticated' } }, 401);
      const p = (o: object) => ({ parentReference: { driveId: 'D1' }, ...o });
      if (url.includes('/shares/u!')) return json(p({ id: 'D1!1', name: 'Sharma Wedding', folder: { childCount: 3 } }));
      if (url.includes('/items/D1!1/children') && !url.includes('skiptoken')) {
        return json({ value: [p({ id: 'D1!2', name: 'Haldi', folder: {} }), p({ id: 'D1!3', name: 'notes.txt', file: {}, size: 12 })], '@odata.nextLink': `${B}/drives/D1/items/D1!1/children?$skiptoken=abc` });
      }
      if (url.includes('skiptoken')) return json({ value: [p({ id: 'D1!4', name: 'C0001.MP4', file: {}, size: 5_000_000_000 })] });
      if (url.includes('/items/D1!2/children')) return json({ value: [p({ id: 'D1!5', name: 'C0002.MP4', file: {}, size: 7 }), p({ id: 'D1!6', name: 'Notebook', package: { type: 'oneNote' } })] });
      if (url.endsWith('/items/D1!5')) return json(p({ id: 'D1!5', name: 'C0002.MP4', size: 7, '@content.downloadUrl': 'https://my.microsoftpersonalcontent.com/personal/d1/_api/v2.0/download?sig=1' }));
      return json({ error: { code: 'itemNotFound' } }, 404);
    };
    const od = createOneDrive({ fetch: fetchImpl });
    const r = await od.scan('https://1drv.ms/f/s!AgaP37NGYuEXhRfQxHRseR7eSxXo');
    expect(r.title).toBe('Sharma Wedding');
    expect(r.folders).toEqual(['Haldi']);
    expect(r.files.map(f => [f.relPath, f.size]).sort()).toEqual([['C0001.MP4', 5_000_000_000], ['Haldi/C0002.MP4', 7], ['notes.txt', 12]]);
    expect(tokens).toBe(2); // first token rejected once, replaced
    const f = r.files.find(x => x.relPath === 'Haldi/C0002.MP4')!;
    expect(await od.resolve(f, '')).toEqual({ url: 'https://my.microsoftpersonalcontent.com/personal/d1/_api/v2.0/download?sig=1', size: 7 });
  });

  it('explains links that are gone or not public', async () => {
    const mk = (status: number, code: string) => createOneDrive({
      fetch: async url => url.includes('badgerp') ? json({ token: 't' }) : json({ error: { code } }, status),
    });
    await expect(mk(404, 'itemNotFound').scan('https://1drv.ms/f/s!x')).rejects.toThrow(/expired or was removed/);
    await expect(mk(403, 'accessDenied').scan('https://1drv.ms/f/s!x')).rejects.toThrow(/isn’t public/);
  });
});

describe('OneDrive for Business / SharePoint (mocked, shaped like live responses)', () => {
  const WEB = 'https://contoso.sharepoint.com/sites/Weddings';
  const LINK = 'https://contoso.sharepoint.com/:f:/s/Weddings/EabCdEf?e=xyz';
  const folders: Record<string, object> = {
    '/sites/Weddings/Shared Documents': {
      Name: 'Shared Documents',
      Folders: [{ Name: 'Forms', ServerRelativeUrl: '/sites/Weddings/Shared Documents/Forms' }, { Name: 'Sharma', ServerRelativeUrl: '/sites/Weddings/Shared Documents/Sharma' }],
      Files: [{ Name: 'readme.txt', Length: '5', UniqueId: 'u-0' }],
    },
    '/sites/Weddings/Shared Documents/Sharma': {
      Name: 'Sharma', Folders: [{ Name: "Bride's Cam", ServerRelativeUrl: "/sites/Weddings/Shared Documents/Sharma/Bride's Cam" }],
      Files: [{ Name: 'C0001.MP4', Length: '5000000000', UniqueId: 'u-1' }],
    },
    "/sites/Weddings/Shared Documents/Sharma/Bride's Cam": { Name: "Bride's Cam", Folders: [], Files: [{ Name: 'A.MOV', Length: '9', UniqueId: 'u-2' }] },
  };
  function fakeSharePoint(landing: string, page = '') {
    const seen: { url: string; credentials?: string }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, credentials: init?.credentials });
      if (url === LINK) return withUrl(new Response(page), landing);
      const m = /GetFolderByServerRelativePath\(decodedurl='(.*)'\)/.exec(url);
      if (m) {
        const path = decodeURIComponent(m[1]).replace(/''/g, "'");
        return folders[path] ? json(folders[path]) : json({}, 404);
      }
      if (url.includes('download.aspx')) return withUrl(new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/5000000000' } }), url);
      return json({}, 404);
    };
    return { seen, od: createOneDrive({ fetch: fetchImpl }) };
  }

  it('lists the shared folder with the guest cookie, skips the library system folder', async () => {
    const { od, seen } = fakeSharePoint(`${WEB}/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2FWeddings%2FShared%20Documents%2FSharma&p=true&ga=1`);
    const r = await od.scan(LINK);
    expect(r.title).toBe('Sharma');
    expect(r.folders).toEqual(["Bride's Cam"]);
    expect(r.files.map(f => [f.relPath, f.size])).toEqual([['C0001.MP4', 5_000_000_000], ["Bride's Cam/A.MOV", 9]]);
    expect(seen.every(s => s.credentials === 'include')).toBe(true);
    const resolved = await od.resolve(r.files[0], LINK);
    expect(resolved).toEqual({ url: `${WEB}/_layouts/15/download.aspx?UniqueId=u-1`, size: 5_000_000_000 });
  });

  it('skips "Forms" only at the library root', async () => {
    const { od } = fakeSharePoint(`${WEB}/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2FWeddings%2FShared%20Documents`);
    const r = await od.scan(LINK);
    expect(r.folders).not.toContain('Forms');
    expect(r.files.map(f => f.relPath)).toContain('readme.txt');
  });

  it('explains password and expired links', async () => {
    await expect(fakeSharePoint(LINK, '<input id="txtPassword">').od.scan(LINK)).rejects.toThrow(/password/);
    await expect(fakeSharePoint(LINK, 'This link has expired').od.scan(LINK)).rejects.toThrow(/expired/);
  });
});
