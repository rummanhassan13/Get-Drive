import { describe, expect, it } from 'vitest';
import { createTeraBox, extractJsToken, parseTeraBoxLink } from '../src/providers/terabox';

const json = (body: unknown, status = 200) => Response.json(body, { status });
const withUrl = (res: Response, url: string) => (Object.defineProperty(res, 'url', { value: url }), res);
const TOKEN = 'A1B2C3'.repeat(32);
const PAGE = `<script>eval(decodeURIComponent(\`function%20fn%28a%29%7Bwindow.jsToken%20%3D%20a%7D%3Bfn%28%22${TOKEN}%22%29\`))</script>`;

describe('link helpers', () => {
  it('reads every link form, dropping the leading "1" of /s/ links', () => {
    expect(parseTeraBoxLink('https://terabox.com/s/1AbCdEf_gh')).toEqual({ surl: 'AbCdEf_gh' });
    expect(parseTeraBoxLink('https://www.1024tera.com/sharing/link?surl=AbCdEf_gh')).toEqual({ surl: 'AbCdEf_gh' });
    expect(parseTeraBoxLink('https://teraboxapp.com/wap/share/filelist?surl=XyZ')).toEqual({ surl: 'XyZ' });
    expect(parseTeraBoxLink('https://www.terasharelink.com/s/1q-w')).toEqual({ surl: 'q-w' });
    expect(parseTeraBoxLink('https://example.com/s/1AbC')).toBeNull();
  });
  it('finds jsToken in the share page', () => {
    expect(extractJsToken(PAGE)).toBe(TOKEN);
  });
});

function fakeTeraBox({ signedIn = true, errno = 0 } = {}) {
  const calls: string[] = [];
  const item = (o: object) => ({ category: '1', md5: 'x', ...o });
  const fetchImpl = async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname === '/sharing/link') return new Response(PAGE);
    if (u.pathname === '/api/shorturlinfo') {
      return json(errno ? { errno } : { errno: 0, shareid: 4580, uk: 4401, sign: 'sig', timestamp: 1796287610, list: [] });
    }
    if (u.pathname === '/share/list') {
      const dir = u.searchParams.get('dir');
      const page = Number(u.searchParams.get('page'));
      if (!dir) {
        // 100 + 1 root items across two pages: one folder and 100 clips.
        const all = [item({ fs_id: '9', server_filename: 'Haldi', isdir: '1', path: '/Wedding/Haldi' }),
          ...Array.from({ length: 100 }, (_, i) => item({ fs_id: String(100 + i), server_filename: `C${String(i).padStart(4, '0')}.MP4`, isdir: '0', size: String(1000 + i), path: `/Wedding/C${i}.MP4`, dlink: signedIn ? `https://d.terabox.com/file/${100 + i}` : '' }))];
        return json({ errno: 0, list: all.slice((page - 1) * 100, page * 100) });
      }
      if (dir === '/Wedding/Haldi') return json({ errno: 0, list: [item({ fs_id: '77', server_filename: 'A.MOV', isdir: '0', size: '5000000000', path: '/Wedding/Haldi/A.MOV', dlink: signedIn ? 'https://d.terabox.com/file/77' : '' })] });
    }
    if (u.host === 'd.terabox.com') {
      return withUrl(new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/5000000000' } }), `https://d6.nephobox.com/file/${u.pathname.split('/').pop()}?sign=cdn`);
    }
    return json({ errno: 2 });
  };
  const tb = createTeraBox({
    fetch: fetchImpl,
    getCookie: async (url, name) => (signedIn && name === 'ndus' && url === 'https://www.1024tera.com/' ? 'session' : undefined),
  });
  return { tb, calls };
}

describe('TeraBox (mocked, shaped like live responses)', () => {
  const LINK = 'https://terabox.com/s/1AbCdEf_gh';

  it('uses the domain the user is signed in to, pages the list and walks subfolders', async () => {
    const { tb, calls } = fakeTeraBox();
    const r = await tb.scan(LINK);
    expect(r.folders).toEqual(['Haldi']);
    expect(r.files).toHaveLength(101);
    expect(r.files.find(f => f.relPath === 'Haldi/A.MOV')?.size).toBe(5_000_000_000);
    expect(calls.every(c => c.startsWith('https://www.1024tera.com/'))).toBe(true);
    expect(calls.find(c => c.includes('shorturlinfo'))).toContain('shorturl=1AbCdEf_gh');
    expect(calls.filter(c => c.includes('/share/list')).every(c => c.includes('shorturl=AbCdEf_gh&') && c.includes(`jsToken=${TOKEN}`))).toBe(true);
  });

  it('resolves to the signed CDN link (supports resume)', async () => {
    const { tb } = fakeTeraBox();
    const r = await tb.scan(LINK);
    const f = r.files.find(x => x.relPath === 'Haldi/A.MOV')!;
    expect(await tb.resolve(f, LINK)).toEqual({ url: 'https://d6.nephobox.com/file/77?sign=cdn', size: 5_000_000_000 });
  });

  it('asks the user to sign in when there is no TeraBox session', async () => {
    const { tb } = fakeTeraBox({ signedIn: false });
    await expect(tb.scan(LINK)).rejects.toThrow(/Sign in at terabox\.com/);
  });

  it('turns TeraBox error codes into plain messages', async () => {
    await expect(fakeTeraBox({ errno: -9 }).tb.scan(LINK)).rejects.toThrow(/password/);
    await expect(fakeTeraBox({ errno: 400210 }).tb.scan(LINK)).rejects.toThrow(/human check/);
    await expect(fakeTeraBox({ errno: 105 }).tb.scan(LINK)).rejects.toThrow(/invalid or has been removed/);
  });
});
