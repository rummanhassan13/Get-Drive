import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGDrive, parseDownloadInterstitial, parseDriveLink, parseEmbeddedFolder } from '../src/providers/gdrive';

// Real pages saved from https://drive.google.com/embeddedfolderview (gdown's public test folder).
const FIX = path.join(__dirname, 'fixtures');
const page = (id: string) => fs.readFileSync(path.join(FIX, `gdrive-${id}.html`), 'utf8');
const ROOT = '1KpLl_1tcK0eeehzN980zbG-3M2nhbVks';

describe('parseDriveLink', () => {
  it.each([
    [`https://drive.google.com/drive/folders/${ROOT}?usp=sharing`, 'folder'],
    [`https://drive.google.com/drive/u/1/folders/${ROOT}`, 'folder'],
    [`https://drive.google.com/drive/mobile/folders/${ROOT}?usp=sharing`, 'folder'],
    ['https://drive.google.com/file/d/1Z2VYnXb01h-3uvEptoQ48Fo__eAn0wc1/view?usp=sharing', 'file'],
    ['https://drive.google.com/open?id=1Z2VYnXb01h-3uvEptoQ48Fo__eAn0wc1', 'file'],
  ])('%s', (url, kind) => expect(parseDriveLink(url)?.kind).toBe(kind));

  it('keeps the resource key of older links', () => {
    expect(parseDriveLink(`https://drive.google.com/drive/folders/${ROOT}?resourcekey=0-abcDEF`)?.resourceKey).toBe('0-abcDEF');
  });
  it('rejects other sites', () => expect(parseDriveLink('https://example.com/folders/abc')).toBeNull());
});

describe('parseEmbeddedFolder', () => {
  it('reads title, subfolders and files', () => {
    const r = parseEmbeddedFolder(page(ROOT))!;
    expect(r.title).toBe('gdown_folder_test');
    expect(r.entries.map(e => `${e.type}:${e.name}`)).toEqual([
      'folder:directory-0', 'folder:directory-1', 'file:fractal.jpg', 'file:this is a file.txt', 'file:tux.jpg',
    ]);
  });
  it('handles empty folders', () => expect(parseEmbeddedFolder(page('1aMZqPaU03E7XOQNXtjSCdguRHBaIQ82m'))!.entries).toEqual([]));
  it('returns null for a sign-in or error page', () => expect(parseEmbeddedFolder('<html><body>Sign in</body></html>')).toBeNull());
});

describe('parseDownloadInterstitial', () => {
  it('follows the large-file virus-scan warning form', () => {
    const html = `<form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
      <input type="hidden" name="id" value="ABC"><input type="hidden" name="export" value="download">
      <input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-1"></form>`;
    expect(parseDownloadInterstitial(html).url).toBe('https://drive.usercontent.google.com/download?id=ABC&export=download&confirm=t&uuid=u-1');
  });
  it('explains the "too many downloads" limit', () => {
    expect(parseDownloadInterstitial('<p>Too many users have viewed or downloaded this file recently.</p>').error).toMatch(/24-hour/);
  });
});

describe('scan (fixtures)', () => {
  it('rebuilds the whole tree with sizes', async () => {
    const fetchImpl = async (url: string) => {
      const folder = /embeddedfolderview\?id=([\w-]+)/.exec(url);
      if (folder) return new Response(page(folder[1]), { status: 200, headers: { 'Content-Type': 'text/html' } });
      return new Response('x', { status: 206, headers: { 'Content-Type': 'image/jpeg', 'Content-Range': 'bytes 0-0/1000' } });
    };
    const r = await createGDrive(fetchImpl).scan(`https://drive.google.com/drive/folders/${ROOT}`);
    expect(r.title).toBe('gdown_folder_test');
    expect(r.folders.sort()).toEqual([
      'directory-0', 'directory-1', 'directory-1/directory-1-0', 'directory-1/directory-1-1', 'directory-1/directory-1-2',
    ]);
    expect(r.files.map(f => f.relPath).sort()).toEqual([
      'directory-1/directory-1-0/lego-doge.jpg', 'directory-1/directory-1-2/earth.jpg', 'directory-1/directory-1-2/sun.jpg',
      'fractal.jpg', 'this is a file.txt', 'tux.jpg',
    ]);
    expect(r.files.every(f => f.size === 1000)).toBe(true);
  });
});
