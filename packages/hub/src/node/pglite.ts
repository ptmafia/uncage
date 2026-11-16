import { PGlite } from '@electric-sql/pglite';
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

/**
 * Single-node hub store on embedded Postgres (PGlite). Omit `dataDir` (or pass `memory://`) for an
 * in-memory database. One process per data dir: this store is not `shared`.
 */
export async function pgliteHubStore(opts: { dataDir?: string } = {}): Promise<HubStore> {
  const db = new PGlite(opts.dataDir);
  const pool = pglitePool(db);
  try {
    await db.waitReady;
    await migrateHubStore(pool);
  } catch (e) {
    await pool.end().catch(() => undefined);
    throw e;
  }
  return sqlHubStore(pool, 'uncage_', false, () => pool.end());
}
