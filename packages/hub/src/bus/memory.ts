import { logKey, type Bus } from './types.js';

/** In-process bus for a single-node hub. */
export function memoryBus(): Bus {
  const subs = new Map<string, Set<(seq: number) => void>>();
  return {
    async notify(log, seq) {
      for (const cb of [...(subs.get(logKey(log)) ?? [])]) {
        try {
          cb(seq);
        } catch {
          // a failing subscriber must not break the others; hints are advisory
        }
      }
    },
    subscribe(log, onHint) {
      const key = logKey(log);
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      // wrap so the same callback subscribed twice gets two independent registrations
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
      subs.clear();
    },
  };
}
