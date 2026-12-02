import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { sqlHubStore, migrateHubStore } from '../store/postgres.js';
import type { HubStore, SqlClient, SqlPool } from '../store/types.js';

/** A FIFO async mutex: `acquire()` resolves with the function that frees it. */
function mutex(): () => Promise<() => void> {
  let tail: Promise<void> = Promise.resolve();
  return () => {
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    const ready = tail.then(() => free);
    tail = tail.then(() => held);
    return ready;
  };
}

export type PglitePool = SqlPool & {
  /** Waits for the open transaction (if any), then closes the database. */
  end(): Promise<void>;
};

/**
 * Presents one PGlite database as a `SqlPool`. PGlite is a single connection, so a checked-out
 * client holds an exclusive lock until `release()`, and a pool-level `query()` waits for it too:
 * statements of concurrent transactions never interleave.
 */
export function pglitePool(db: PGlite): PglitePool {
  const acquire = mutex();
  const run = <R>(text: string, params?: unknown[]) =>
    db.query<R>(text, params).then((r) => ({ rows: r.rows }));
  let ended: Promise<void> | undefined;
  return {
    async query<R>(text: string, params?: unknown[]) {
      const free = await acquire();
      try {
        return await run<R>(text, params);
      } finally {
        free();
      }
    },
    async connect(): Promise<SqlClient> {
      const free = await acquire();
      let released = false;
      return {
        query: <R>(text: string, params?: unknown[]) => {
          if (released) return Promise.reject(new Error('SqlClient used after release()'));
          return run<R>(text, params);
        },
        release() {
          if (released) return;
          released = true;
          free();
        },
      };
    },
    end() {
      return (ended ??= acquire().then(async (free) => {
        try {
          await db.close();
        } finally {
          free();
        }
      }));
    },
  };
}

/** `@electric-sql/pglite` is an optional peer: it is loaded only when a PGlite store is opened. */
async function loadPglite(): Promise<typeof import('@electric-sql/pglite')> {
  try {
    return await import(/* webpackIgnore: true */ '@electric-sql/pglite');
  } catch (e) {
    throw new Error('pgliteHubStore needs the optional peer dependency @electric-sql/pglite: install it next to @uncage/hub.', { cause: e });
  }
}

export const LOCK_FILE = '.uncage-hub.lock';

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Takes `<dir>/.uncage-hub.lock` (created exclusively, holding our PID). A lock left by a process
 * that is no longer alive is taken over; a live holder (including this process) is an error.
 * Resolves with the function that releases it.
 */
async function lockDataDir(dir: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await open(path, 'wx');
      try {
        await fh.writeFile(`${process.pid}\n`);
      } finally {
        await fh.close();
      }
      return () => unlink(path).catch(() => undefined);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number.parseInt((await readFile(path, 'utf8').catch(() => '')).trim(), 10);
      if (attempt === 0 && Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isAlive(pid)) {
        await unlink(path).catch(() => undefined);
        continue;
      }
      const who = pid === process.pid ? 'this process' : Number.isInteger(pid) && pid > 0 ? `process ${pid}` : 'another process';
      throw new Error(
        `PGlite data dir ${dir} is already open by ${who} (lock file ${path}). ` +
          'Only one hub store may use a data dir at a time; close the other store, or delete the lock file if no hub is running.',
        { cause: e },
      );
    }
  }
}

/** The on-disk directory for a PGlite `dataDir`, or undefined when it is not a file path (`memory://`, ...). */
const diskDir = (dataDir: string | undefined): string | undefined => {
  if (dataDir === undefined || dataDir === '') return undefined;
  if (dataDir.startsWith('file://')) return dataDir.slice('file://'.length);
  return dataDir.includes('://') ? undefined : dataDir;
};

/**
 * Single-node hub store on embedded Postgres (PGlite). Omit `dataDir` (or pass `memory://`) for an
 * in-memory database. One process per data dir, enforced by a `.uncage-hub.lock` file in it (a
 * stale lock from a dead process is taken over): this store is not `shared`.
 */
export async function pgliteHubStore(opts: { dataDir?: string } = {}): Promise<HubStore> {
  const { PGlite } = await loadPglite();
  const dir = diskDir(opts.dataDir);
  const unlock = dir === undefined ? async () => undefined : await lockDataDir(dir);
  let pool: PglitePool | undefined;
  try {
    const db = new PGlite(opts.dataDir);
    pool = pglitePool(db);
    await db.waitReady;
    await migrateHubStore(pool);
  } catch (e) {
    await pool?.end().catch(() => undefined);
    await unlock();
    throw e;
  }
  const p = pool;
  return sqlHubStore(p, 'uncage_', false, async () => {
    try {
      await p.end();
    } finally {
      await unlock();
    }
  });
}
