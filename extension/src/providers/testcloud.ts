// Local fake cloud for automated end-to-end tests (bench/server.mjs /share/tree).
// Only included in `wxt build --mode e2e`.
import type { Provider } from './types';

const RE = /^http:\/\/127\.0\.0\.1:\d+\/share\//;

export function createTestCloud(): Provider {
  return {
    id: 'testcloud',
    label: 'Test cloud',
    matches: url => RE.test(url),
    async scan(shareUrl) {
      const tree = await (await fetch(new URL('/share/tree', shareUrl))).json();
      return { title: tree.title, folders: tree.folders, files: tree.files.map((f: { relPath: string; size: number }) => ({ ...f, remoteId: f.relPath, kind: 'file' })) };
    },
    async resolve(file, shareUrl) {
      return { url: new URL(`/file?size=${file.size}&name=${encodeURIComponent(file.remoteId)}`, shareUrl).toString(), size: file.size! };
    },
  };
}
