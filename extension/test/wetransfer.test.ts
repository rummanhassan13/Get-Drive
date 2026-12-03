import { describe, expect, it } from 'vitest';
import { createWeTransfer, parseWeTransferLink } from '../src/providers/wetransfer';

const ID = '4f3c2b1a0e9d8c7b6a5f4e3d2c1b0a9f20261201093000';
const LONG = `https://wetransfer.com/downloads/${ID}/a1b2c3`;

describe('parseWeTransferLink', () => {
  it('reads link and email-recipient forms', () => {
    expect(parseWeTransferLink(LONG)).toEqual({ transferId: ID, securityHash: 'a1b2c3' });
    expect(parseWeTransferLink(`${LONG}?t_exp=1&utm_source=x`)).toEqual({ transferId: ID, securityHash: 'a1b2c3' });
    expect(parseWeTransferLink(`https://wetransfer.com/downloads/${ID}/r9e8c7/a1b2c3`))
      .toEqual({ transferId: ID, recipientId: 'r9e8c7', securityHash: 'a1b2c3' });
    expect(parseWeTransferLink(`https://studio.wetransfer.com/downloads/${ID}/a1b2c3`)?.transferId).toBe(ID);
    expect(parseWeTransferLink('https://wetransfer.com/')).toBeNull();
  });
  it('recognises short links', () => {
    const wt = createWeTransfer({ fetch: async () => new Response('') });
    expect(wt.matches('https://we.tl/t-AbCdEf1234')).toBe(true);
    expect(wt.matches(LONG)).toBe(true);
    expect(wt.matches('https://www.dropbox.com/scl/fo/a/b')).toBe(false);
  });
});

function fakeWeTransfer(prepare: object, status = 200) {
  const calls: { url: string; body?: any }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith('https://we.tl/')) {
      const res = new Response('<html></html>', { status: 200 });
      Object.defineProperty(res, 'url', { value: `https://wetransfer.com/downloads/${ID}/r9e8c7/a1b2c3` });
      return res;
    }
    if (url.endsWith('/prepare-download')) return Response.json(prepare, { status });
    if (url.endsWith('/download')) return Response.json({ direct_link: 'https://download.wetransfer.com/eu2/signed?token=abc' });
    if (url.startsWith('https://download.wetransfer.com/')) {
      const res = new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/5000000000' } });
      Object.defineProperty(res, 'url', { value: url });
      return res;
    }
    return new Response('not found', { status: 404 });
  };
  return { calls, wt: createWeTransfer({ fetch: fetchImpl }) };
}

describe('scan + resolve (mocked WeTransfer API)', () => {
  it('lists files, rebuilds folders and asks for single-file links', async () => {
    const { wt, calls } = fakeWeTransfer({
      state: 'downloadable',
      display_name: 'Sharma Wedding',
      items: [
        { id: 'f1', name: 'Haldi/Cam A/C0001.MP4', size: 5_000_000_000, type: 'file' },
        { id: 'f2', name: 'notes.txt', size: 12, type: 'file' },
      ],
    });
    const r = await wt.scan('https://we.tl/t-AbCdEf1234');
    expect(r.title).toBe('Sharma Wedding');
    expect(r.folders.sort()).toEqual(['Haldi', 'Haldi/Cam A']);
    expect(r.files.map(f => [f.relPath, f.size, f.remoteId])).toEqual([
      ['Haldi/Cam A/C0001.MP4', 5_000_000_000, 'f1'], ['notes.txt', 12, 'f2'],
    ]);
    const prep = calls.find(c => c.url.endsWith('/prepare-download'))!;
    expect(prep.url).toBe(`https://wetransfer.com/api/v4/transfers/${ID}/prepare-download`);
    expect(prep.body).toEqual({ security_hash: 'a1b2c3', recipient_id: 'r9e8c7' });

    const resolved = await wt.resolve(r.files[0], 'https://we.tl/t-AbCdEf1234');
    expect(resolved).toEqual({ url: 'https://download.wetransfer.com/eu2/signed?token=abc', size: 5_000_000_000 });
    const dl = calls.find(c => c.url.endsWith('/download'))!;
    expect(dl.body).toEqual({ intent: 'single_file', file_ids: ['f1'], security_hash: 'a1b2c3', recipient_id: 'r9e8c7' });
    // The short link is followed once, not for every file.
    expect(calls.filter(c => c.url.startsWith('https://we.tl/'))).toHaveLength(1);
  });

  it('accepts the older "files" field and falls back to the zip name for the title', async () => {
    const { wt } = fakeWeTransfer({ recommended_filename: 'wetransfer_haldi_2026-12-01.zip', files: [{ id: 'a', name: 'A.MOV', size: 3 }] });
    const r = await wt.scan(LONG);
    expect(r.title).toBe('wetransfer_haldi_2026-12-01');
    expect(r.files).toHaveLength(1);
  });

  it('explains expired transfers', async () => {
    const { wt } = fakeWeTransfer({ message: 'Transfer not found' }, 404);
    await expect(wt.scan(LONG)).rejects.toThrow(/expired/);
  });
});
