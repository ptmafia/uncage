import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';

/**
 * The real path `p` names, following every symlink along the way. Components that do not exist yet
 * are appended as given (they are not symlinks); `..` steps up from the real path reached so far, so
 * `link/..` leaves the link's target, not the link. Null when the path cannot be resolved safely: a
 * dangling symlink (writing through it would create its target), a symlink loop, or an unreadable
 * directory.
 */
export async function resolveReal(p: string): Promise<string | null> {
  // Never normalise lexically first (`resolve`/`join` would collapse `link/..` past the symlink).
  const abs = isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
  const { root } = parse(abs);
  let cur: string;
  try {
    cur = await realpath(root);
  } catch {
    return null;
  }
  let existing = true;
  for (const part of abs.slice(root.length).split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      cur = dirname(cur);
      existing = true;
      continue;
    }
    const next = join(cur, part);
    if (!existing) {
      cur = next;
      continue;
    }
    try {
      cur = await realpath(next);
      continue;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    // Missing: a dangling symlink is refused; a plain missing name ends the existing prefix.
    try {
      await lstat(next);
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') return null;
    }
    existing = false;
    cur = next;
  }
  return cur;
}

/** Whether `child` is `parent` or below it (both absolute, already real). */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Path forms a runtime or shell resolves differently from a plain join, so they are never judged:
 * `~` and `~user` (expanded by the runtime), and on Windows drive-relative paths (`C:foo`) and any
 * path starting with a slash or backslash: root-relative (current drive), UNC and device paths.
 */
export function ambiguousPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (path.startsWith('~')) return true;
  if (platform !== 'win32') return false;
  if (/^[a-zA-Z]:(?![\\/])/.test(path)) return true;
  return /^[\\/]/.test(path);
}

/**
 * Whether `path` (absolute, or relative to `workspace`) really lies inside `workspace` once every
 * symlink in both is resolved (Review Focus 1). Unresolvable and ambiguous paths (`ambiguousPath`)
 * are outside.
 */
export async function pathInWorkspace(workspace: string, path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (path.length === 0 || ambiguousPath(path, platform)) return false;
  const ws = await resolveReal(workspace);
  if (ws === null) return false;
  const target = await resolveReal(isAbsolute(path) ? path : `${workspace}${sep}${path}`);
  return target !== null && isWithin(ws, target);
}
