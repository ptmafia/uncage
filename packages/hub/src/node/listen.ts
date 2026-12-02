import type { PGlite } from '@electric-sql/pglite';
import type { PgListen } from '../bus/postgres.js';

/** `listen` for `postgresBus` backed by PGlite's in-process LISTEN support. */
export function pgliteListen(db: PGlite): PgListen {
  return async (channel, onPayload) => {
    const unsub = await db.listen(channel, onPayload);
    return async () => {
      await unsub();
    };
  };
}
