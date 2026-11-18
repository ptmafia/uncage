import { STATUS_CODES, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { AGENT_WS_CLOSE, MAX_AGENT_FRAME_BYTES } from '@uncage/protocol';
import type { RawData, WebSocket } from 'ws';
import type { Hub } from '../hub.js';
import { silentLogger, type HubLogger } from '../logger.js';

export type AttachWebSocketOptions = {
  /** Upgrade path. Default `${hub.basePath}/agent/ws`. */
  path?: string;
  /** Ping interval; a socket that misses two pongs in a row is terminated. Default 30 s. */
  heartbeatMs?: number;
  /** Receives unexpected failures while upgrading (they are answered 500 or the socket is destroyed). Default: silent. */
  logger?: HubLogger;
};

const CLOSE_GRACE_MS = 1_000;
const DETACH_GRACE_MS = 2_000;
const NOT_FOUND = 'HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n';

/** Builds the Web `Request` of a Node request: `http(s)://<host><url>` and every header. */
export function nodeRequestUrl(req: IncomingMessage, url = req.url ?? '/'): string {
  const tls = (req.socket as { encrypted?: boolean }).encrypted === true;
  return `${tls ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${url}`;
}

/** Copies the headers of a Node request (repeated headers joined with `, `). */
export function nodeRequestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(':')) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

/** Writes a refusal `Response` as a raw HTTP/1.1 response on a not-yet-upgraded socket, then ends it. */
async function refuse(socket: Duplex, res: Response): Promise<void> {
  const body = Buffer.from(await res.arrayBuffer());
  let head = `HTTP/1.1 ${res.status} ${res.statusText || STATUS_CODES[res.status] || ''}\r\n`;
  res.headers.forEach((value, name) => {
    if (name !== 'content-length' && name !== 'connection') head += `${name}: ${value}\r\n`;
  });
  head += `content-length: ${body.length}\r\nconnection: close\r\n\r\n`;
  if (socket.destroyed) return;
  socket.write(head);
  socket.end(body);
}

const toText = (data: RawData): string =>
  Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as Buffer).toString('utf8');

/**
 * Serves the agent WebSocket transport on a Node HTTP server: upgrades on `path` go through
 * `hub.agentChannel` (a refusal is written as a plain HTTP response), every other upgrade is left
 * to the server's other listeners (answered 404 when there is none). `ws` is an optional peer,
 * loaded here on first use. Resolves to `detach()`: stops accepting upgrades, closes this adapter's
 * sockets with 1001 and waits (bounded) for their channels to end.
 */
export async function attachWebSocket(
  hub: Pick<Hub, 'basePath' | 'agentChannel'>,
  server: Server,
  opts: AttachWebSocketOptions = {},
): Promise<() => Promise<void>> {
  let wsModule: typeof import('ws');
  try {
    wsModule = await import('ws');
  } catch (e) {
    throw new Error(`attachWebSocket needs the optional peer dependency "ws" (>=8): install it. (${String(e)})`, {
      cause: e,
    });
  }
  const { WebSocketServer } = wsModule;
  const path = opts.path ?? `${hub.basePath}/agent/ws`;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AGENT_FRAME_BYTES });
  const logger = opts.logger ?? silentLogger;
  const sockets = new Set<WebSocket>();
  /** Every channel this adapter opened that has not ended yet: detach() waits for them. */
  const channels = new Set<Promise<unknown>>();
  let detached = false;

  const serve = (ws: WebSocket, channel: Exclude<Awaited<ReturnType<Hub['agentChannel']>>, Response>) => {
    sockets.add(ws);
    let gone = false;
    const onGone = () => {
      if (gone) return;
      gone = true;
      clearInterval(heartbeat);
      sockets.delete(ws);
      channel.close();
    };
    ws.on('close', onGone);
    ws.on('error', onGone);

    ws.on('message', (data) => {
      void channel.receive(toText(data)).then((reply) => {
        if (reply !== null && ws.readyState === ws.OPEN) ws.send(reply);
      });
    });

    void channel.closed.then(({ code, reason }) => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
      setTimeout(() => {
        if (ws.readyState !== ws.CLOSED) ws.terminate();
      }, CLOSE_GRACE_MS).unref();
    });

    let pongSincePing = true;
    let missed = 0;
    ws.on('pong', () => (pongSincePing = true));
    const heartbeat = setInterval(() => {
      missed = pongSincePing ? 0 : missed + 1;
      if (missed >= 2) {
        ws.terminate();
        return;
      }
      pongSincePing = false;
      if (ws.readyState === ws.OPEN) ws.ping();
    }, heartbeatMs);
    heartbeat.unref();
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string | null;
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      pathname = null;
    }
    if (pathname !== path) {
      // Not ours. When no other listener can answer it, the socket would hang unauthenticated forever.
      if (server.listenerCount('upgrade') === 1) {
        socket.on('error', () => {});
        socket.end(NOT_FOUND);
      }
      return;
    }
    socket.on('error', () => {});
    void (async () => {
      let channel: Awaited<ReturnType<Hub['agentChannel']>>;
      try {
        channel = await hub.agentChannel(new Request(nodeRequestUrl(req), { headers: nodeRequestHeaders(req) }));
      } catch (e) {
        logger.warn('uncage hub: agent upgrade failed', { url: req.url, error: String(e) });
        channel = Response.json({ code: 'internal', message: 'Internal error' }, { status: 500 });
      }
      if (channel instanceof Response) {
        await refuse(socket, channel);
        return;
      }
      const open = channel;
      const settled: Promise<unknown> = open.closed.then(() => channels.delete(settled));
      channels.add(settled);
      if (detached || socket.destroyed) {
        open.close();
        socket.destroy();
        return;
      }
      // A handshake `ws` aborts (bad headers) never calls back: the socket's close ends the channel.
      socket.once('close', () => open.close());
      wss.handleUpgrade(req, socket, head, (ws) => serve(ws, open));
    })().catch((e: unknown) => {
      logger.warn('uncage hub: agent upgrade failed', { url: req.url, error: String(e) });
      socket.destroy();
    });
  };
  server.on('upgrade', onUpgrade);

  return async () => {
    if (detached) return;
    detached = true;
    server.off('upgrade', onUpgrade);
    const open = [...sockets];
    await Promise.all(
      open.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === ws.CLOSED) return resolve();
            const timer = setTimeout(() => ws.terminate(), DETACH_GRACE_MS);
            ws.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            ws.close(AGENT_WS_CLOSE.goingAway, 'server detached');
          }),
      ),
    );
    // Each channel ends once its socket is gone, after its in-flight replies (bounded).
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...channels]),
      new Promise<void>((r) => (timer = setTimeout(r, DETACH_GRACE_MS))),
    ]);
    clearTimeout(timer);
    wss.close();
  };
}
