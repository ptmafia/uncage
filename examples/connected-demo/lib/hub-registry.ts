import type { HubOptions } from '@uncage/hub';
import type { createDemoHub } from './hub.ts';

export type Demo = Awaited<ReturnType<typeof createDemoHub>>;
const KEY = Symbol.for('uncage.connected-demo.hub');
const slots = globalThis as Record<symbol, Promise<Demo> | undefined>;

/** `server.ts` and the separately bundled Next.js routes share this process's demo. */
export function publishDemo(demo: Demo): void {
  slots[KEY] = Promise.resolve(demo);
}

export function getDemo(waitUntil?: HubOptions['waitUntil']): Promise<Demo> {
  if (slots[KEY]) return slots[KEY];
  const pending = import('./hub.ts').then(({ createDemoHub }) => createDemoHub(waitUntil));
  slots[KEY] = pending;
  void pending.catch(() => {
    if (slots[KEY] === pending) delete slots[KEY];
  });
  return pending;
}
