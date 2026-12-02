import { describe, expect, it } from 'vitest';
import { PathAllocator, sanitizePath, sanitizeSegment } from '../src/lib/paths';

describe('sanitizeSegment', () => {
  it('replaces characters Windows rejects', () => {
    expect(sanitizeSegment('Bride: "first look" 10/12?.mp4')).toBe('Bride_ _first look_ 10_12_.mp4');
  });
  it('strips trailing dots and spaces', () => expect(sanitizeSegment('Reception. ')).toBe('Reception'));
  it('renames reserved device names', () => {
    expect(sanitizeSegment('CON')).toBe('_CON');
    expect(sanitizeSegment('nul.txt')).toBe('_nul.txt');
  });
  it('shortens very long names but keeps the extension', () => {
    const s = sanitizeSegment('a'.repeat(300) + '.MP4');
    expect(s.length).toBeLessThanOrEqual(180);
    expect(s.endsWith('.MP4')).toBe(true);
  });
  it('never returns empty', () => expect(sanitizeSegment('...')).toBe('_'));
});

describe('PathAllocator', () => {
  it('keeps unique paths unchanged', () => {
    const a = new PathAllocator();
    expect(a.allocate('Haldi/Cam A/C0001.MP4')).toBe('Haldi/Cam A/C0001.MP4');
    expect(a.allocate('Haldi/Cam B/C0001.MP4')).toBe('Haldi/Cam B/C0001.MP4');
  });
  it('numbers duplicates, case-insensitively', () => {
    const a = new PathAllocator();
    expect(a.allocate('Day 1/C0001.MP4')).toBe('Day 1/C0001.MP4');
    expect(a.allocate('Day 1/C0001.MP4')).toBe('Day 1/C0001 (2).MP4');
    expect(a.allocate('day 1/c0001.mp4')).toBe('day 1/c0001 (3).mp4');
  });
  it('sanitises every folder level', () => expect(sanitizePath('a:b/c*d/e.mov')).toBe('a_b/c_d/e.mov'));
});
