import { describe, expect, it } from 'vitest';
import { ambiguousPath } from './paths-check.js';

describe('ambiguousPath', () => {
  it('flags home expansion everywhere and drive-relative, root-relative, UNC and device paths on Windows', () => {
    for (const p of ['~', '~/.ssh/id_rsa', '~root/x', '~\\x']) {
      expect(ambiguousPath(p, 'darwin')).toBe(true);
      expect(ambiguousPath(p, 'win32')).toBe(true);
    }
    for (const p of ['C:foo', 'c:..\\x', 'D:', '\\foo', '/foo', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '//server/share']) {
      expect(ambiguousPath(p, 'win32')).toBe(true);
    }
    for (const p of ['C:\\Users\\me\\Uncage\\a\\x', 'C:/Users/me/x', 'src\\a.ts', 'a/~b']) {
      expect(ambiguousPath(p, 'win32')).toBe(false);
    }
    for (const p of ['/Users/me/Uncage/a/x', 'src/a.ts', 'C:foo', 'a/~b']) {
      expect(ambiguousPath(p, 'linux')).toBe(false);
    }
  });
});
