import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const posix = process.platform !== 'win32';

/** Path equality as the filesystem sees it (Windows paths are case-insensitive). */
const samePath = (a: string, b: string): boolean => (posix ? a === b : a.toLowerCase() === b.toLowerCase());

/**
 * A run dir (or one of its agent-owned ancestors below the home) is not the real directory the
 * agent made: a symlink, another kind of file, another user's, or resolving elsewhere. A run may
 * have replaced it to widen the next run's sandbox profile (review A1): the run is refused.
 */
export class PathTamperedError extends Error {
  /** The offending path, relative to the home (absolute for a workspace outside it). */
  readonly path: string;
  constructor(path: string, why: string) {
    super(`run dir ${isAbsolute(path) ? path : `~/${path}`} was tampered with (${why}); move it aside to run this site again`);
    this.name = 'PathTamperedError';
    this.path = path;
  }
}

/**
 * Checks every existing component of each `dirs` entry below `home` (ancestors first, the home
 * itself excluded) without following links: each must be a directory, not a symlink, owned by
 * this user (POSIX), and its real path must be the expected one (the real home joined with the
 * same names). With `mustExist`, a missing component is refused too.
 */
async function check(realHome: string, home: string, dirs: string[], mustExist: boolean): Promise<void> {
  const seen = new Set<string>();
  for (const dir of dirs) {
    const rel = relative(home, dir);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`run dir ${JSON.stringify(dir)} is not below the home`);
    let cur = realHome;
    let shown = '';
    for (const name of rel.split(sep)) {
      cur = join(cur, name);
      shown = shown ? `${shown}/${name}` : name;
      if (seen.has(cur)) continue;
      const st = await lstat(cur).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (st === null) {
        if (mustExist) throw new PathTamperedError(shown, 'missing');
        break;
      }
      if (st.isSymbolicLink()) throw new PathTamperedError(shown, 'a symbolic link');
      if (!st.isDirectory()) throw new PathTamperedError(shown, 'not a directory');
      if (posix && process.getuid && st.uid !== process.getuid()) throw new PathTamperedError(shown, 'owned by another user');
      if (!samePath(await realpath(cur), cur)) throw new PathTamperedError(shown, 'resolves elsewhere');
      seen.add(cur);
    }
  }
}

/**
 * Creates a run's dirs (mode 0700) under `home` after checking that none of them, nor any
 * agent-owned ancestor below the home, was swapped for a link (review A1, ledger "Ruling (final
 * A1)"); checks again once they exist, then chmods them (never through a link). Throws
 * `PathTamperedError` on a mismatch, before anything is created or chmodded.
 */
export async function ensureRunDirs(home: string, dirs: string[]): Promise<void> {
  const realHome = await realpath(home);
  await check(realHome, home, dirs, false);
  for (const dir of dirs) await mkdir(join(realHome, relative(home, dir)), { recursive: true, mode: 0o700 });
  await check(realHome, home, dirs, true);
  if (posix) for (const dir of dirs) await chmod(join(realHome, relative(home, dir)), 0o700);
}

/**
 * Creates (mode 0700) or checks a workspace that is not the default one below the home
 * (`AgentOptions.workspaceOf`): it must be a real directory of this user, not a link, whose real
 * path is `dir` itself (callers pass `checkWorkspaceDir`'s result). An existing directory keeps its
 * mode. Throws `PathTamperedError` otherwise.
 */
export async function ensureWorkspaceDir(dir: string): Promise<void> {
  if (!isAbsolute(dir)) throw new Error(`workspace ${JSON.stringify(dir)} is not absolute`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink()) throw new PathTamperedError(dir, 'a symbolic link');
  if (!st.isDirectory()) throw new PathTamperedError(dir, 'not a directory');
  if (posix && process.getuid && st.uid !== process.getuid()) throw new PathTamperedError(dir, 'owned by another user');
  if (!samePath(await realpath(dir), dir)) throw new PathTamperedError(dir, 'resolves elsewhere');
}
