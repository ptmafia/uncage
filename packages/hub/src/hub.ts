import { registerAgentRoutes } from './agent-api.js';
import { registerBrowserRoutes } from './browser-api.js';
import { memoryBus, pollBus, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse } from './http/errors.js';
import { createRouter } from './http/router.js';
import { silentLogger, type HubLogger } from './logger.js';
import type { HubStore } from './store/types.js';
import { createToolRunner, type SiteTool } from './tools.js';

export type HubOptions = {
  /**
   * The site's public URL. Its origin is the only `Origin` a browser POST may carry (CSRF guard);
   * browser POSTs must also be `content-type: application/json`.
   */
  publicUrl: string;
  basePath?: string;
  store: HubStore;
  bus?: Bus | 'poll';
  getUser: (req: Request) => Promise<{ id: string } | null>;
  /** Site tools offered to every run. Names must be unique. */
  tools?: SiteTool[];
  longPollMs?: number;
  streamMaxMs?: number;
  pollIntervalMs?: number;
  /** Identifies this node when claiming tool calls. Default: random per hub. */
  nodeId?: string;
  now?: () => Date;
  /**
   * Keeps background work (site tool handlers) alive after the response is sent, e.g. Vercel's
   * `waitUntil` or a Workers `ctx.waitUntil`. Without it the hub tracks the work itself.
   */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Receives what the hub tolerated (skipped agent reports, failed bus hints). Default: silent. */
  logger?: HubLogger;
};

export type Hub = {
  /** null = not a hub route. */
  handle(req: Request): Promise<Response | null>;
  /** Resolves when all background work started so far (site tool calls) has settled. */
  idle(): Promise<void>;
  /** Waits (up to 5 s) for background work, then stops the hub's own bus. */
  close(): Promise<void>;
};

const CLOSE_IDLE_MS = 5_000;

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

  const toolRunner = createToolRunner({
    store,
    bus,
    tools: opts.tools ?? [],
    nodeId: opts.nodeId ?? `node_${crypto.randomUUID()}`,
    now,
    logger,
    ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
  });

  const router = createRouter(basePath);
  registerAgentRoutes(router, { store, bus, longPollMs, pollIntervalMs, now, logger, toolRunner });
  registerBrowserRoutes(router, {
    store,
    publicOrigin: new URL(opts.publicUrl).origin,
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
    idle: () => toolRunner.idle(),
    async close() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([toolRunner.idle(), new Promise<void>((r) => (timer = setTimeout(r, CLOSE_IDLE_MS)))]);
      clearTimeout(timer);
      if (ownsBus) await bus.close();
    },
  };
}
