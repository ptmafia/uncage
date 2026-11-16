import type { Bus } from './bus/index.js';
import type { Hint } from './ingest.js';
import type { HubLogger } from './logger.js';

/** Publishes hints after commit. A failed hint only delays readers until their next poll, so it is logged, never thrown. */
export async function publishHints(bus: Bus, hints: Hint[], logger: HubLogger): Promise<void> {
  await Promise.all(
    hints.map(async (h) => {
      try {
        await bus.notify(h.log, h.seq);
      } catch (e) {
        logger.warn('uncage hub: bus hint publish failed', { log: h.log, seq: h.seq, error: String(e) });
      }
    }),
  );
}
