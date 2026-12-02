import type { Hub } from '../hub.js';
import { silentLogger, type HubLogger } from '../logger.js';

/** How often the Node adapter sweeps by default. */
export const SWEEP_INTERVAL_MS = 3_600_000;

/**
 * Runs `hub.sweep()` every `intervalMs` (default 1 h) on an unref'd timer (it never keeps the process
 * alive), until the returned stop function is called or the hub closes. A failed sweep is logged.
 */
export function startSweeping(
  hub: Pick<Hub, 'sweep' | 'closing'> & Partial<Pick<Hub, 'logger'>>,
  opts: { intervalMs?: number; logger?: HubLogger } = {},
): () => void {
  const intervalMs = opts.intervalMs ?? SWEEP_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs < 1) throw new Error(`startSweeping: intervalMs must be >= 1, got ${String(intervalMs)}`);
  const logger = opts.logger ?? hub.logger ?? silentLogger;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void hub
      .sweep()
      .catch((e: unknown) => logger.warn('uncage hub: sweep failed', { error: String(e) }))
      .finally(() => (running = false));
  }, intervalMs);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    hub.closing.removeEventListener('abort', stop);
  };
  if (hub.closing.aborted) stop();
  else hub.closing.addEventListener('abort', stop, { once: true });
  return stop;
}
