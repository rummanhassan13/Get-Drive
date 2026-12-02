// Turn cloud file/folder names into names that are valid on Windows, macOS and Linux,
// and make sure two different cloud files never map to the same local path.

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MAX_SEGMENT = 180; // leaves headroom under Windows' 255-char name limit

export function sanitizeSegment(name: string): string {
  let s = name.normalize('NFC').replace(ILLEGAL, '_');
  // Windows strips trailing dots/spaces, which would make "a." and "a" collide.
  s = s.replace(/[. ]+$/, '');
  if (!s) s = '_';
  if (RESERVED.test(s)) s = '_' + s;
  if (s.length > MAX_SEGMENT) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, MAX_SEGMENT - ext.length) + ext;
  }
  return s;
}

export function sanitizePath(relPath: string): string {
  return relPath.split('/').filter(Boolean).map(sanitizeSegment).join('/');
}

/**
 * Assigns unique local paths. Comparison is case-insensitive because Windows and macOS
 * file systems are. The second "C0001.MP4" in a folder becomes "C0001 (2).MP4".
 */
export class PathAllocator {
  private used = new Set<string>();

  allocate(relPath: string): string {
    const clean = sanitizePath(relPath);
    if (this.claim(clean)) return clean;
    const slash = clean.lastIndexOf('/');
    const dir = slash >= 0 ? clean.slice(0, slash + 1) : '';
    const name = clean.slice(slash + 1);
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let n = 2; ; n++) {
      const candidate = `${dir}${stem} (${n})${ext}`;
      if (this.claim(candidate)) return candidate;
    }
  }

  private claim(p: string): boolean {
    const key = p.toLowerCase();
    if (this.used.has(key)) return false;
    this.used.add(key);
    return true;
  }
}
