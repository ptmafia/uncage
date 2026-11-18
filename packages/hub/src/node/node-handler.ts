import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Hub } from '../hub.js';
import { nodeRequestHeaders, nodeRequestUrl } from './ws.js';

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

/**
 * Adapts the hub's Fetch handler to Node: builds a `Request` (streamed body; its `signal` aborts when
 * the client disconnects) and streams the `Response` back chunk by chunk, so SSE flushes per event.
 * A non-hub path goes to `next()` when given (Express/Connect middleware), else answers 404.
 */
export function toNodeHandler(hub: Pick<Hub, 'handle'>): NodeHandler {
  return (req, res, next) => {
    void handle(hub, req, res, next);
  };
}

async function handle(hub: Pick<Hub, 'handle'>, req: IncomingMessage, res: ServerResponse, next?: () => void) {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  try {
    const method = req.method ?? 'GET';
    // Express strips a mount prefix from req.url; the hub routes on the full path.
    const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url;
    const init: RequestInit & { duplex?: 'half' } = { method, headers: nodeRequestHeaders(req), signal: ac.signal };
    if (method !== 'GET' && method !== 'HEAD') {
      init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
      init.duplex = 'half';
    }
    const response = await hub.handle(new Request(nodeRequestUrl(req, url), init));
    if (response === null) {
      if (next) next();
      else json(res, 404, { code: 'not_found', message: 'Not found' });
      return;
    }
    await writeResponse(res, response);
  } catch {
    if (!res.headersSent) json(res, 500, { code: 'internal', message: 'Internal error' });
    else res.destroy();
  }
}
