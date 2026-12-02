import { describe, expect, it } from 'vitest';
import { createDropbox, parseDropboxLink, withDl1 } from '../src/providers/dropbox';

const LINK = 'https://www.dropbox.com/scl/fo/abc123linkkey/AAsecureHASH?rlkey=rl0key&dl=0';

describe('parseDropboxLink', () => {
  it('extracts keys', () => {
    expect(parseDropboxLink(LINK)).toEqual({ linkKey: 'abc123linkkey', secureHash: 'AAsecureHASH', rlkey: 'rl0key' });
  });
  it('switches a view link to direct download', () => {
    expect(withDl1('https://www.dropbox.com/scl/fo/k/h/C0001.MP4?rlkey=r&dl=0')).toBe('https://www.dropbox.com/scl/fo/k/h/C0001.MP4?rlkey=r&dl=1');
  });
});

describe('scan (mocked Dropbox web endpoint)', () => {
  it('walks subfolders and follows paging', async () => {
    const bodies: URLSearchParams[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (!url.endsWith('list_shared_link_folder_entries')) return new Response('', { status: 200 });
      const form = new URLSearchParams(String(init!.body));
      bodies.push(form);
      const sub = form.get('sub_path');
      const json =
        sub === '' && !form.get('voucher') ? {
          folder: { filename: 'Sharma Wedding' },
          entries: [
            { filename: 'Haldi', is_dir: true, href: 'https://www.dropbox.com/scl/fo/abc123linkkey/HHaldi/Haldi?rlkey=rl0key&dl=0' },
            { filename: 'notes.txt', is_dir: false, bytes: 12, href: 'https://www.dropbox.com/scl/fo/abc123linkkey/AAsecureHASH/notes.txt?rlkey=rl0key&dl=0' },
          ],
          share_tokens: [{ secureHash: 'HHaldi' }, { secureHash: 'Hnotes' }],
          has_more_entries: true, next_request_voucher: 'v2',
        }
        : sub === '' ? {
          entries: [{ filename: 'C0001.MP4', is_dir: false, bytes: 5_000_000_000, href: 'https://www.dropbox.com/scl/fo/x/y/C0001.MP4?rlkey=rl0key&dl=0' }],
          share_tokens: [{ secureHash: 'Hc1' }], has_more_entries: false,
        }
        : {
          entries: [{ filename: 'C0002.MP4', is_dir: false, bytes: 7, href: 'https://www.dropbox.com/scl/fo/x/z/C0002.MP4?rlkey=rl0key&dl=0' }],
          share_tokens: [{ secureHash: 'Hc2' }], has_more_entries: false,
        };
      return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const dbx = createDropbox({ fetch: fetchImpl, getCookie: async () => 'csrf-t' });
    const r = await dbx.scan(LINK);
    expect(r.title).toBe('Sharma Wedding');
    expect(r.folders).toEqual(['Haldi']);
    expect(r.files.map(f => [f.relPath, f.size])).toEqual([
      ['notes.txt', 12], ['C0001.MP4', 5_000_000_000], ['Haldi/C0002.MP4', 7],
    ]);
    const sub = bodies.find(b => b.get('sub_path') === '/Haldi')!;
    expect(sub.get('secure_hash')).toBe('HHaldi');
    expect(sub.get('link_key')).toBe('abc123linkkey');
    expect(sub.get('t')).toBe('csrf-t');
  });
});
