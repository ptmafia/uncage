import type { SqlPool } from '../store/types.js';
import { logKey, type Bus, type LogRef } from './types.js';

export type PgListen = (channel: string, onPayload: (payload: string) => void) => Promise<() => Promise<void>>;

/** `"<kind>:<id>:<seq>"` -> key `"<kind>:<id>"` and seq; ids may contain ':'. */
function parse(payload: string): { key: string; seq: number } | undefined {
  const last = payload.lastIndexOf(':');
  const first = payload.indexOf(':');
  if (first < 0 || last <= first) return undefined;
  const seq = Number(payload.slice(last + 1));
  if (!Number.isSafeInteger(seq)) return undefined;
  return { key: payload.slice(0, last), seq };
}

/**
 * Bus over Postgres LISTEN/NOTIFY. `listen` must hold a dedicated connection (LISTEN cannot go
 * through a pooled one); `notify` uses `pg_notify` on the pool. Payload is `"<kind>:<id>:<seq>"`
 * only, so it stays far below the 8000 byte limit and never carries log data.
 */
export async function postgresBus(opts: { pool: SqlPool; listen: PgListen; channel?: string }): Promise<Bus> {
  const channel = opts.channel ?? 'uncage_hub';
  const subs = new Map<string, Set<(seq: number) => void>>();
  const stop = await opts.listen(channel, (payload) => {
    const p = parse(payload);
    if (!p) return;
    for (const cb of [...(subs.get(p.key) ?? [])]) {
      try {
        cb(p.seq);
      } catch {
        // advisory hints: a failing subscriber must not break the others
      }
    }
  });
  let closed = false;
  return {
    async notify(log: LogRef, seq: number) {
      await opts.pool.query('SELECT pg_notify($1, $2)', [channel, `${logKey(log)}:${seq}`]);
    },
    subscribe(log, onHint) {
      const key = logKey(log);
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      const cb = (seq: number) => onHint(seq);
      set.add(cb);
      return () => {
        const s = subs.get(key);
        if (!s) return;
        s.delete(cb);
        if (s.size === 0) subs.delete(key);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      subs.clear();
      await stop();
    },
  };
}
