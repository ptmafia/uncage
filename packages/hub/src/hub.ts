import { CapabilityManifestSchema, DEFAULT_MANIFEST, MAX_FILE_BYTES_DEFAULT, SSE_HEARTBEAT_MS, manifestHash, type CapabilityManifest, type ProtocolRange } from '@uncage/protocol';
import { z } from 'zod';
import { agentAuth, registerAgentRoutes } from './agent-api.js';
import { createAgentChannel, type AgentChannel } from './agent-channel.js';
import type { Attention } from './attention.js';
import { createAgentCore, type AgentCore, type ServedManifest } from './agent-core.js';
import { UNAUTHORIZED, bearerToken } from './auth.js';
import { browserAuth, csrfRefusal, registerBrowserRoutes, trustedOriginSet, uploadCsrfRefusal } from './browser-api.js';
import { registerFileRoutes } from './files.js';
import { memoryBus, pollBus, type Bus } from './bus/index.js';
import { HubHttpError, errorResponse } from './http/errors.js';
import { createRouter } from './http/router.js';
import { installScriptResponse, type InstallScriptKind } from './install-scripts.js';
import { silentLogger, type HubLogger } from './logger.js';
import { discoveryResponse, registerPairingRoutes, type HubUser, type MachineConnectedEvent } from './pairing.js';
import type { BlobStore } from './store/blob.js';
import type { HubStore } from './store/types.js';
import { SWEEP_GRACE_MS, sweepStore, type SweepOptions, type SweepResult } from './sweep.js';
import { createToolRunner, type SiteTool } from './tools.js';

export type { HubUser, MachineConnectedEvent } from './pairing.js';
export type { Attention } from './attention.js';
export type { SweepOptions, SweepResult } from './sweep.js';

export type HubOptions = HubAttentionOptions & {
  /**
   * The site's public URL. Its origin is the only `Origin` a browser POST may carry (CSRF guard);
   * browser POSTs must also be `content-type: application/json`.
   */
  publicUrl: string;
  /**
   * Extra exact origins allowed past the CSRF guard besides `publicUrl`'s, e.g. your browser
   * extension's side panel (`chrome-extension://<id>`), which sends the site's cookie with its own
   * `Origin`. Exact origins only (extension origins, `https://…`, or `http://` on localhost); a
   * wildcard, path or other scheme throws. Adds no CORS headers. Default: none.
   */
  trustedOrigins?: string[];
  basePath?: string;
  store: HubStore;
  bus?: Bus | 'poll';
  /** Override the supported protocol range for version-skew tests. */
  protocolRange?: ProtocolRange;
  /**
   * The signed-in user of a browser request, or null. `label` (an email or display name) is shown on
   * the pairing page so the user sees which account a computer joins; it is sanitized before use.
   */
  getUser: (req: Request) => Promise<HubUser | null>;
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
  /**
   * What this site may do on a connected computer (spec §6.1); agents confirm it locally and enforce
   * it (I4). Default: `DEFAULT_MANIFEST` with `tools` = the names of `tools`. Raising `version` (or
   * changing anything) makes every agent ask its user again.
   */
  capabilities?: CapabilityManifest;
  /**
   * The site page where a signed-in user approves a loopback pairing (it calls `GET /api/pair` and
   * `POST /api/pair/approve`). Default `<publicUrl origin><basePath>/pair`: the hub leaves that path
   * (and `<basePath>/machines/:id/disconnect`) to the site, so `handle` returns null for them.
   */
  pairPageUrl?: string;
  /** Link in the post-connect notice. Default `<pairPageUrl origin><basePath>/machines/<id>/disconnect`. */
  disconnectUrl?: (machineId: string) => string;
  /**
   * Called (in the background) after a computer paired with a user's account, by loopback or ticket:
   * notify the user ("a computer just connected to your account; not you? disconnect"). Failures are
   * logged and do not fail the pairing.
   */
  onMachineConnected?: (e: MachineConnectedEvent) => void | Promise<void>;
  /**
   * The client IP of a request (shown on the machine and in the notice, and the key of the pairing
   * exchange rate limit). Default: unknown (`null`): the hub never trusts `X-Forwarded-For` itself;
   * return it from here only when your proxy sets it.
   */
  clientIp?: (req: Request) => string | null;
  /**
   * Where file bytes live. Default: the store's own blob table (Postgres `bytea`, written inside the
   * metadata transaction); pass `createS3BlobStore(...)` for S3/R2 (bytes are written before the
   * metadata transaction and never deleted inline: unused chunk blobs wait for a sweep).
   */
  blobs?: BlobStore;
  /** Per-file size limit in bytes (uploads over it are refused 413 `file_too_large`). Default 25 MiB (`MAX_FILE_BYTES_DEFAULT`). */
  maxFileBytes?: number;
};

export type HubAttentionOptions = {
  /**
   * Called (in the background, after commit) once per approval request and per run that ended
   * `completed` or `failed`: push the user. Failures are logged and never fail ingest.
   */
  onAttention?: (a: Attention) => void | Promise<void>;
  /** Include approval/run text in `Attention.content`. Default false: attentions are content-free. */
  attentionContent?: boolean;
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
  /** Resolves when all background work started so far (site tool calls, connection notices) has settled. */
  idle(): Promise<void>;
  /**
   * Removes what interrupted uploads and dropped references left behind, once older than `graceMs`
   * (default 24 h): files still `pending` (their upload never completed) with their chunks, and, with an
   * external `blobs` store (S3), blobs no file or chunk names any more (the store's own blob table
   * deletes those inline). Safe to run on several nodes at once. The Node adapter (`toNodeHandler`) runs
   * it every hour; on serverless call it from a cron route. Resolves zeros once `close()` has begun.
   */
  sweep(o?: SweepOptions): Promise<SweepResult>;
  /** Aborted when `close()` begins (adapters stop their timers on it). */
  readonly closing: AbortSignal;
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

/** The validated manifest to serve; the hash covers the value exactly as given (ledger X24). */
function servedManifest(opts: HubOptions): () => Promise<ServedManifest> {
  const manifest: CapabilityManifest = opts.capabilities
    ? structuredClone(opts.capabilities)
    : { ...DEFAULT_MANIFEST, tools: (opts.tools ?? []).map((t) => t.name) };
  const r = CapabilityManifestSchema.safeParse(manifest);
  if (!r.success) throw new Error(`createHub: invalid capabilities: ${z.prettifyError(r.error)}`);
  let served: Promise<ServedManifest> | undefined;
  return () => (served ??= manifestHash(manifest).then((hash) => ({ manifest, hash })));
}

/** The BlobStore and size limit a hub uses. Internal; exported for tests. */
export function fileOptions(opts: Pick<HubOptions, 'blobs' | 'maxFileBytes' | 'store'>): { blobs: BlobStore; maxFileBytes: number } {
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES_DEFAULT;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0) {
    throw new Error(`createHub: maxFileBytes must be a non-negative integer, got ${String(maxFileBytes)}`);
  }
  return { blobs: opts.blobs ?? opts.store.blobs, maxFileBytes };
}

const split = (p: string): string[] => p.split('/').filter(Boolean);

export function createHub(opts: HubOptions): Hub {
  const basePath = (opts.basePath ?? '/uncage').replace(/\/+$/, '');
  const { store } = opts;
  const { blobs, maxFileBytes } = fileOptions(opts);
  const served = servedManifest(opts);
  const publicOrigin = new URL(opts.publicUrl).origin;
  const trustedOrigins = trustedOriginSet(opts.trustedOrigins);
  const hubUrl = `${publicOrigin}${basePath}`;
  const pairPageUrl = opts.pairPageUrl ?? `${publicOrigin}${basePath}/pair`;
  const pairPageOrigin = new URL(pairPageUrl).origin;
  const disconnectUrl = opts.disconnectUrl ?? ((id: string) => `${pairPageOrigin}${basePath}/machines/${encodeURIComponent(id)}/disconnect`);
  const discovery = { hub: hubUrl, pairPage: pairPageUrl };
  const baseParts = split(basePath);
  /** `<basePath>/pair` and `<basePath>/machines/:id/disconnect` are the site's pages (ledger X26). */
  const isSitePage = (pathname: string): boolean => {
    const parts = split(pathname);
    if (baseParts.some((s, i) => parts[i] !== s)) return false;
    const rest = parts.slice(baseParts.length);
    return (rest.length === 1 && rest[0] === 'pair') || (rest.length === 3 && rest[0] === 'machines' && rest[2] === 'disconnect');
  };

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
  // Background work besides tool calls (connection notices): idle() and close() wait for it.
  const background = new Set<Promise<unknown>>();
  const notify = (e: MachineConnectedEvent) => {
    const hook = opts.onMachineConnected;
    if (!hook) return;
    const p = (async () => hook(e))().catch((error: unknown) =>
      logger.warn('uncage hub: onMachineConnected failed', { machineId: e.machine.id, error: String(error) }),
    );
    background.add(p);
    void p.then(() => background.delete(p));
    track(p);
    opts.waitUntil?.(p);
  };
  const emitAttention = (list: readonly Attention[]) => {
    const hook = opts.onAttention;
    if (!hook) return;
    for (const a of list) {
      const p = (async () => hook(a))().catch((error: unknown) =>
        logger.warn('uncage hub: onAttention failed', { sessionId: a.sessionId, kind: a.kind, error: String(error) }),
      );
      background.add(p);
      void p.then(() => background.delete(p));
      track(p);
      opts.waitUntil?.(p);
    }
  };
  const clientIp = (req: Request): string | null => {
    try {
      return opts.clientIp?.(req) || null;
    } catch (e) {
      logger.warn('uncage hub: clientIp failed', { error: String(e) });
      return null;
    }
  };

  const core = createAgentCore({
    store, bus, longPollMs, pollIntervalMs, now, logger, toolRunner, served, closeSignal: closing.signal,
    protocolRange: opts.protocolRange,
    attention: { content: opts.attentionContent === true, emit: emitAttention },
  });
  /** A hello or reports that arrives once close() has begun is refused (503): it would not be waited for. */
  const open = () => {
    if (closing.signal.aborted) throw new HubHttpError(503, { code: 'internal', message: 'The hub is closing; retry shortly' });
  };
  const agentCore: AgentCore = {
    authenticate: (token) => core.authenticate(token),
    hello: async (m, body) => (open(), track(core.hello(m, body))),
    commands: (m, after, signal) => track(core.commands(m, after, signal)),
    reports: async (m, body) => (open(), track(core.reports(m, body))),
    manifest: () => core.manifest(),
    grant: async (m, body) => (open(), track(core.grant(m, body))),
    revoke: (m) => track(core.revoke(m)),
  };
  registerAgentRoutes(router, agentCore);
  router.add('GET', '/.well-known/uncage', async () => discoveryResponse(discovery));
  // The installers (public, like the site's own pages): the site origin and the CLI version substituted.
  const installScript = (kind: InstallScriptKind) => async () => {
    try {
      return installScriptResponse(kind, { origin: publicOrigin, scriptUrl: `${hubUrl}/install.${kind}` });
    } catch (e) {
      logger.warn('uncage hub: no install script for this site', { error: String(e) });
      return errorResponse(404, { code: 'not_found', message: 'Install scripts are served only for an https:// site (or http:// on localhost)' });
    }
  };
  router.add('GET', '/install.sh', installScript('sh'));
  router.add('GET', '/install.ps1', installScript('ps1'));
  registerPairingRoutes(
    router,
    { store, publicOrigin, hubUrl, served, clientIp, disconnectUrl, notify, now },
    browserAuth(publicOrigin, opts.getUser, csrfRefusal, trustedOrigins),
  );
  registerFileRoutes(
    router,
    { store, blobs, external: blobs !== store.blobs, maxFileBytes, now, logger },
    {
      upload: browserAuth(publicOrigin, opts.getUser, uploadCsrfRefusal, trustedOrigins),
      browser: browserAuth(publicOrigin, opts.getUser, csrfRefusal, trustedOrigins),
      agent: agentAuth(agentCore),
    },
  );
  registerBrowserRoutes(router, {
    store,
    externalBlobs: blobs !== store.blobs,
    publicOrigin,
    trustedOrigins,
    bus,
    getUser: opts.getUser,
    tools: opts.tools ?? [],
    served,
    longPollMs,
    streamMaxMs,
    pollIntervalMs,
    heartbeatMs: SSE_HEARTBEAT_MS,
    closeSignal: closing.signal,
    now,
    logger,
  });

  return {
    basePath,
    logger,
    async handle(req) {
      const { pathname } = new URL(req.url);
      // Discovery lives at the site root too, whatever the basePath.
      if (pathname === '/.well-known/uncage' && req.method === 'GET') return discoveryResponse(discovery);
      if (isSitePage(pathname)) return null;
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
      const auth = await agentCore.authenticate(token);
      if (!('machine' in auth) || !token) return errorResponse(401, 'refused' in auth ? auth.refused : UNAUTHORIZED);
      const { machine } = auth;
      if (closing.signal.aborted) return retry();
      const channel = createAgentChannel({ core: agentCore, machineId: machine.id, token, machine, closeSignal: closing.signal, logger });
      track(channel.closed);
      return channel;
    },
    async sweep(o = {}) {
      if (closing.signal.aborted) return { pendingFiles: 0, orphanBlobs: 0 };
      const graceMs = o.graceMs ?? SWEEP_GRACE_MS;
      if (!Number.isFinite(graceMs) || graceMs < 0) throw new Error(`hub.sweep: graceMs must be a non-negative number, got ${String(graceMs)}`);
      return track(sweepStore({ store, blobs, external: blobs !== store.blobs, logger }, { graceMs, now: o.now ?? now() }));
    },
    closing: closing.signal,
    async idle() {
      await Promise.allSettled([...background]);
      await toolRunner.idle();
    },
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
