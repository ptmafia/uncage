import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Hub } from '../hub.js';
import { silentLogger, type HubLogger } from '../logger.js';
import { nodeRequestHeaders, nodeRequestUrl } from './request.js';
import { startSweeping } from './sweeper.js';

/** A Node (`node:http`, Express, Connect) request handler. */
export type NodeHandler = (req: IncomingMessage, res: ServerResponse, next?: () => void) => void;

const json = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
};

/** Resolves on 'drain', or on 'close' when the client is gone. */
const drained = (res: ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  if (response.statusText) res.statusMessage = response.statusText;
  const cookies = response.headers.getSetCookie();
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') res.setHeader(name, value);
  });
  if (cookies.length > 0) res.setHeader('set-cookie', cookies);
  if (!response.body) {
    res.end();
    return;
  }
  // Headers go out now: an SSE client sees the stream open before the first event.
  res.flushHeaders();
  const reader = response.body.getReader();
  const onClose = () => {
    if (!res.writableFinished) void reader.cancel().catch(() => {});
  };
  res.on('close', onClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) break;
      if (!res.write(value)) await drained(res);
    }
    if (!res.destroyed) res.end();
  } finally {
    res.off('close', onClose);
    if (res.destroyed) void reader.cancel().catch(() => {});
  }
}

/** True when `pathname` is `basePath` or below it (the only paths `hub.handle` can answer). */
const inBase = (pathname: string, basePath: string) =>
  basePath === '' || pathname === basePath || pathname.startsWith(`${basePath}/`);

/**
 * The request body as a Web stream that touches `req` only when first read: until then `req` is
 * left untouched, so a `next()` middleware still gets the whole body.
 */
function lazyBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        await reader?.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * The body a body-parser middleware (e.g. `express.json()`) already read into `req.body`, re-serialized:
 * a Buffer, typed array or string as-is, anything else as JSON. Undefined when the stream is unread.
 */
function preParsedBody(req: IncomingMessage): string | Uint8Array<ArrayBuffer> | undefined {
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed === undefined || !req.readableEnded) return undefined;
  if (typeof parsed === 'string') return parsed;
  if (parsed instanceof Uint8Array) return new Uint8Array(parsed);
  return JSON.stringify(parsed);
}

export type NodeHandlerOptions = {
  /** Receives unexpected failures (answered 500, or the response is destroyed). Default: the hub's logger. */
  logger?: HubLogger;
  /**
   * How often to run `hub.sweep()` (pending uploads and unused S3 blobs past their grace period) on an
   * unref'd timer that stops when the hub closes. Default 1 h; `false` turns it off (sweep yourself).
   */
  sweepIntervalMs?: number | false;
};

/**
 * Adapts the hub's Fetch handler to Node: builds a `Request` (streamed body; its `signal` aborts when
 * the client disconnects) and streams the `Response` back chunk by chunk, so SSE flushes per event.
 * A path outside `basePath` goes to `next()` when given (Express/Connect middleware), else answers
 * 404; its request body is left unread for the next handler. Paths under `basePath` are the hub's (an
 * unknown one answers the hub's 404), except the site pages the hub leaves alone (`handle` returns
 * null: they go to `next()` too). `/.well-known/uncage` is offered to the hub as well. Mount it before body parsers: a body a parser already
 * consumed is rebuilt from `req.body` as a fallback (parsed JSON is re-serialized). It also runs
 * `hub.sweep()` hourly (option `sweepIntervalMs`).
 */
export function toNodeHandler(
  hub: Pick<Hub, 'handle' | 'basePath'> & Partial<Pick<Hub, 'logger' | 'sweep' | 'closing'>>,
  opts: NodeHandlerOptions = {},
): NodeHandler {
  const logger = opts.logger ?? hub.logger ?? silentLogger;
  if (opts.sweepIntervalMs !== false && hub.sweep && hub.closing) {
    startSweeping({ sweep: hub.sweep.bind(hub), closing: hub.closing }, { logger, ...(opts.sweepIntervalMs !== undefined ? { intervalMs: opts.sweepIntervalMs } : {}) });
  }
  return (req, res, next) => {
    void handle(hub, req, res, logger, next);
  };
}

const WELL_KNOWN = '/.well-known/uncage';

const notOurs = (res: ServerResponse, next?: () => void) => {
  if (next) next();
  else json(res, 404, { code: 'not_found', message: 'Not found' });
};

async function handle(
  hub: Pick<Hub, 'handle' | 'basePath'>,
  req: IncomingMessage,
  res: ServerResponse,
  logger: HubLogger,
  next?: () => void,
) {
  // Express strips a mount prefix from req.url; the hub routes on the full path.
  const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/';
  let pathname: string;
  try {
    pathname = new URL(url, 'http://x').pathname;
  } catch {
    pathname = '';
  }
  // The hub also answers site discovery at the root (`GET /.well-known/uncage`), whatever its basePath.
  if (!inBase(pathname, hub.basePath) && pathname !== WELL_KNOWN) {
    notOurs(res, next);
    return;
  }
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  try {
    const method = req.method ?? 'GET';
    const init: RequestInit & { duplex?: 'half' } = { method, headers: nodeRequestHeaders(req), signal: ac.signal };
    if (method !== 'GET' && method !== 'HEAD') {
      const parsed = preParsedBody(req);
      if (parsed !== undefined) {
        init.body = parsed;
        // The original framing no longer describes the rebuilt body.
        (init.headers as Headers).delete('content-length');
        (init.headers as Headers).delete('transfer-encoding');
      } else {
        init.body = lazyBody(req);
        init.duplex = 'half';
      }
    }
    const response = await hub.handle(new Request(nodeRequestUrl(req, url), init));
    if (response === null) {
      notOurs(res, next);
      return;
    }
    await writeResponse(res, response);
  } catch (e) {
    logger.warn('uncage hub: node request failed', { method: req.method, url, error: String(e) });
    if (!res.headersSent) json(res, 500, { code: 'internal', message: 'Internal error' });
    else res.destroy();
  }
}
