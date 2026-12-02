import type { Bus } from './types.js';

/** No wake-ups at all: readers rely entirely on their poll interval. */
export function pollBus(): Bus {
  return {
    async notify() {},
    subscribe: () => () => {},
    async close() {},
  };
}
