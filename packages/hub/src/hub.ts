import { registerAgentRoutes } from './agent-api.js';
import { createAgentChannel, type AgentChannel } from './agent-channel.js';
import { createAgentCore, type AgentCore } from './agent-core.js';
import { bearerToken } from './auth.js';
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
  /** Longest wait of one long-poll request (agent commands, JSON events). Default 25 s. */
  longPollMs?: number;
  /** An SSE response closes this long after it opened; the client resumes by cursor. Default 240 s. */
  streamMaxMs?: number;
  /**
   * How often a waiting reader re-reads its log without a hint. Default 1 s with `bus: 'poll'` (no
   * wake-ups at all); 15 s with a real bus, where it only covers a lost hint.
   */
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
  /** The normalized base path every hub route lives under, e.g. `/uncage` (no trailing slash). */
  basePath: string;
  /** The hub's logger (`opts.logger`, silent by default); the Node adapters log through it unless given their own. */
  logger: HubLogger;
  /** null = not a hub route. */
  handle(req: Request): Promise<Response | null>;
  /**
   * Opens an agent channel (the WebSocket transport's frame handler) for the machine whose token is
   * in `Authorization: Bearer`. Answers a `Response` instead: 401 for a missing, unknown or revoked
   * token; 503 (`retry-after: 1`) while the hub is closing. Does not check the request path.
   */
  agentChannel(req: Request): Promise<AgentChannel | Response>;
  /** Resolves when all background work started so far (site tool calls) has settled. */
  idle(): Promise<void>;
  /**
   * Ends open long-polls, SSE streams and agent channels (`1001`), waits (up to 5 s in all) for agent
   * operations in flight (hello, reports) and then for background work, then stops the hub's own bus.
   */
  close(): Promise<void>;
};

const CLOSE_IDLE_MS = 5_000;

type Timings = { longPollMs: number; streamMaxMs: number; pollIntervalMs: number };

/** A finite option clamped to >= 1 ms, else `fallback`. */
const ms = (v: number | undefined, fallback: number): number => (v !== undefined && Number.isFinite(v) ? Math.max(1, Math.round(v)) : fallback);

/** Resolved waits. `wakes`: the bus delivers hints (anything but `'poll'`). Internal; exported for tests. */
export function hubTimings(opts: Pick<HubOptions, 'longPollMs' | 'streamMaxMs' | 'pollIntervalMs'>, wakes: boolean): Timings {
  return {
    longPollMs: ms(opts.longPollMs, 25_000),
    streamMaxMs: ms(opts.streamMaxMs, 240_000),
    pollIntervalMs: ms(opts.pollIntervalMs, wakes ? 15_000 : 1_000),
  };
}

export function createHub(opts: HubOptions): Hub {
  const basePath = (opts.basePath ?? '/uncage').replace(/\/+$/, '');
  const { store } = opts;

  let bus: Bus;
  let ownsBus = false;
  const wakes = opts.bus !== 'poll';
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

  const { longPollMs, streamMaxMs, pollIntervalMs } = hubTimings(opts, wakes);
  const now = opts.now ?? (() => new Date());
  // Aborted by close(): every open long-poll and SSE stream ends at once.
  const closing = new AbortController();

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
  // Agent operations in flight (HTTP or channel) and open channels: close() waits for them before it
  // waits for the tool runner, so no ingest commits or tool handler starts after close() resolves.
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    const done = () => void inflight.delete(p);
    p.then(done, done);
    return p;
  };
  const core = createAgentCore({ store, bus, longPollMs, pollIntervalMs, now, logger, toolRunner, closeSignal: closing.signal });
  /** A hello or reports that arrives once close() has begun is refused (503): it would not be waited for. */
  const open = () => {
    if (closing.signal.aborted) throw new HubHttpError(503, { code: 'internal', message: 'The hub is closing; retry shortly' });
  };
  const agentCore: AgentCore = {
    authenticate: (token) => core.authenticate(token),
    hello: async (m, body) => (open(), track(core.hello(m, body))),
    commands: (m, after, signal) => track(core.commands(m, after, signal)),
    reports: async (m, body) => (open(), track(core.reports(m, body))),
  };
  registerAgentRoutes(router, agentCore);
  registerBrowserRoutes(router, {
    store,
    publicOrigin: new URL(opts.publicUrl).origin,
    bus,
    getUser: opts.getUser,
    tools: opts.tools ?? [],
    longPollMs,
    streamMaxMs,
    pollIntervalMs,
    heartbeatMs: 15_000,
    closeSignal: closing.signal,
    now,
    logger,
  });

  return {
    basePath,
    logger,
    async handle(req) {
      const m = router.match(req);
      if (!m.inBase) return null;
      if (!m.handler) {
        return m.pathMatched
          ? withAllow(errorResponse(405, { code: 'invalid_request', message: 'Method not allowed' }), m.allow)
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
    async agentChannel(req) {
      const retry = () => {
        const res = errorResponse(503, { code: 'internal', message: 'The hub is closing; retry shortly' });
        res.headers.set('retry-after', '1');
        return res;
      };
      if (closing.signal.aborted) return retry();
      const token = bearerToken(req);
      const machine = await agentCore.authenticate(token);
      if (!machine || !token) return errorResponse(401, { code: 'unauthorized', message: 'Missing or invalid machine token' });
      if (closing.signal.aborted) return retry();
      const channel = createAgentChannel({ core: agentCore, machineId: machine.id, token, machine, closeSignal: closing.signal, logger });
      track(channel.closed);
      return channel;
    },
    idle: () => toolRunner.idle(),
    async close() {
      closing.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = (async () => {
        // Ops that started before close() (a slow ingest) commit first, then the tool calls they started.
        await Promise.allSettled([...inflight]);
        await toolRunner.idle();
      })();
      await Promise.race([drained, new Promise<void>((r) => (timer = setTimeout(r, CLOSE_IDLE_MS)))]);
      clearTimeout(timer);
      if (ownsBus) await bus.close();
    },
  };
}

function withAllow(res: Response, allow: string[] | undefined): Response {
  if (allow && allow.length > 0) res.headers.set('allow', allow.join(', '));
  return res;
}
