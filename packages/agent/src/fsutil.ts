import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const posix = process.platform !== 'win32';

/** Create a directory (and parents) with mode 0700; chmod is skipped on win32. */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (posix) await chmod(dir, 0o700);
}

/** Write `data` to a temp file (mode 0600) and rename it over `path`. */
export async function writeFileAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await ensureDir(dirname(path));
  try {
    await writeFile(tmp, data, { mode: 0o600 });
    if (posix) await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}
