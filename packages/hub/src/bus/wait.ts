import type { Bus, LogRef } from './types.js';

/**
 * Long-poll a log: read once; if empty, wait for a bus hint or the poll interval and read again.
 * Resolves `[]` on timeout or abort. Subscription and timers are released on every exit path.
 */
export async function waitForLog<T extends { seq: number }>(opts: {
  bus: Bus;
  log: LogRef;
  after: number;
  read: (after: number) => Promise<T[]>;
  timeoutMs: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
}): Promise<T[]> {
  const { bus, log, after, read, timeoutMs, pollIntervalMs, signal } = opts;
  if (signal?.aborted) return [];
  let wake: (() => void) | undefined;
  let hinted: boolean;
  // Subscribe before the first read so a hint landing between read and wait is not missed.
  const unsubscribe = bus.subscribe(log, () => {
    hinted = true;
    wake?.();
  });
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    for (;;) {
      hinted = false;
      const rows = await read(after);
      if (rows.length > 0) return rows;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) return [];
      if (hinted) continue;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, Math.min(pollIntervalMs, remaining));
        if (signal) {
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      clearTimeout(timer);
      wake = undefined;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
      if (signal?.aborted) return [];
    }
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    unsubscribe();
  }
}
