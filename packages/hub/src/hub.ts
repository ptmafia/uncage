import { machineAuth } from './auth.js';
import { memoryBus, pollBus, type Bus } from './bus/index.js';
import { errorResponse } from './http/errors.js';
import { createRouter } from './http/router.js';
import type { HubStore } from './store/types.js';
import type { SiteTool } from './tools-types.js';

export type HubOptions = {
  publicUrl: string;
  basePath?: string;
  store: HubStore;
  bus?: Bus | 'poll';
  getUser: (req: Request) => Promise<{ id: string } | null>;
  tools?: SiteTool[];
  longPollMs?: number;
  streamMaxMs?: number;
  pollIntervalMs?: number;
  nodeId?: string;
  now?: () => Date;
};

export type Hub = {
  /** null = not a hub route. */
  handle(req: Request): Promise<Response | null>;
  close(): Promise<void>;
};

export function createHub(opts: HubOptions): Hub {
  const basePath = (opts.basePath ?? '/uncage').replace(/\/+$/, '');
  const { store } = opts;

  let bus: Bus;
  let ownsBus = false;
  if (opts.bus === 'poll') {
    bus = pollBus();
    ownsBus = true;
  } else if (opts.bus) {
    bus = opts.bus;
  } else if (!store.shared) {
    bus = memoryBus();
    ownsBus = true;
  } else {
    throw new Error('createHub: a shared store needs an explicit `bus` (a Bus, e.g. postgresBus, or "poll")');
  }
  void bus;

  const router = createRouter(basePath);
  const notImplemented = (req: Request) =>
    machineAuth(req, store).then((m) =>
      m
        ? errorResponse(501, { code: 'internal', message: 'not implemented' })
        : errorResponse(401, { code: 'unauthorized', message: 'Missing or invalid machine token' }),
    );
  router.add('GET', '/agent/commands', ({ req }) => notImplemented(req));
  router.add('POST', '/agent/reports', ({ req }) => notImplemented(req));
  router.add('POST', '/agent/hello', ({ req }) => notImplemented(req));

  return {
    async handle(req) {
      const m = router.match(req);
      if (!m.inBase) return null;
      if (!m.handler) {
        return m.pathMatched
          ? errorResponse(405, { code: 'invalid_request', message: 'Method not allowed' })
          : errorResponse(404, { code: 'not_found', message: 'Not found' });
      }
      return m.handler({ req, url: new URL(req.url), params: m.params });
    },
    async close() {
      if (ownsBus) await bus.close();
    },
  };
}
