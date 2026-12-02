import type { RemoteFile } from '../providers/types';

export interface TreeNode {
  name: string;
  path: string;
  folders: Map<string, TreeNode>;
  files: RemoteFile[];
  fileCount: number; // recursive
  bytes: number;     // recursive, known sizes only
  unknownSizes: number;
}

const node = (name: string, path: string): TreeNode =>
  ({ name, path, folders: new Map(), files: [], fileCount: 0, bytes: 0, unknownSizes: 0 });

export function buildTree(title: string, folders: string[], files: RemoteFile[]): TreeNode {
  const root = node(title, '');
  const dirOf = (path: string) => {
    let cur = root;
    for (const part of path.split('/').filter(Boolean)) {
      let next = cur.folders.get(part);
      if (!next) { next = node(part, cur.path ? `${cur.path}/${part}` : part); cur.folders.set(part, next); }
      cur = next;
    }
    return cur;
  };
  folders.forEach(dirOf);
  for (const f of files) {
    const slash = f.relPath.lastIndexOf('/');
    dirOf(slash >= 0 ? f.relPath.slice(0, slash) : '').files.push(f);
  }
  const total = (n: TreeNode) => {
    n.fileCount = n.files.length;
    n.bytes = n.files.reduce((s, f) => s + (f.size ?? 0), 0);
    n.unknownSizes = n.files.filter(f => f.size === undefined).length;
    for (const c of n.folders.values()) {
      total(c);
      n.fileCount += c.fileCount; n.bytes += c.bytes; n.unknownSizes += c.unknownSizes;
    }
  };
  total(root);
  return root;
}
