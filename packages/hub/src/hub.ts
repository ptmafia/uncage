import { registerAgentRoutes } from './agent-api.js';
import { registerBrowserRoutes } from './browser-api.js';
import { memoryBus, pollBus, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse } from './http/errors.js';
import { createRouter } from './http/router.js';
import { silentLogger, type HubLogger } from './logger.js';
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
  /** Receives what the hub tolerated (skipped agent reports, failed bus hints). Default: silent. */
  logger?: HubLogger;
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
  const logger = opts.logger ?? silentLogger;

  const longPollMs = opts.longPollMs ?? 25_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const now = opts.now ?? (() => new Date());

  const router = createRouter(basePath);
  registerAgentRoutes(router, { store, bus, longPollMs, pollIntervalMs, now, logger });
  registerBrowserRoutes(router, {
    store,
    bus,
    getUser: opts.getUser,
    tools: opts.tools ?? [],
    longPollMs,
    streamMaxMs: opts.streamMaxMs ?? 240_000,
    pollIntervalMs,
    heartbeatMs: 15_000,
    now,
    logger,
  });

  return {
    async handle(req) {
      const m = router.match(req);
      if (!m.inBase) return null;
      if (!m.handler) {
        return m.pathMatched
          ? errorResponse(405, { code: 'invalid_request', message: 'Method not allowed' })
          : errorResponse(404, { code: 'not_found', message: 'Not found' });
      }
      try {
        return await m.handler({ req, url: new URL(req.url), params: m.params });
      } catch (e) {
        if (e instanceof HubHttpError) return errorResponse(e.status, e.body);
        logger.warn('uncage hub: request failed', { method: req.method, url: req.url, error: String(e) });
        return errorResponse(500, { code: 'internal', message: 'Internal error' });
      }
    },
    async close() {
      if (ownsBus) await bus.close();
    },
  };
}
