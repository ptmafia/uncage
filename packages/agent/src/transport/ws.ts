import {
  parseHubFrame,
  type AgentHelloResponse,
  type AgentReportsResponse,
  type CommandsFrame,
  type HubFrame,
  type ProtocolVersion,
} from '@uncage/protocol';
import { WebSocket, type RawData } from 'ws';
import { silentLogger, type AgentLogger } from '../logger.js';
import {
  abortReason,
  errorFromStatus,
  resolveToken,
  tryJson,
  unavailable,
  type AgentTransport,
  type TokenSource,
  type TransportError,
} from './types.js';

export type WsTransportOptions = {
  /** The agent WebSocket URL, e.g. `wss://site.example/uncage/agent/ws` (see `defaultWsUrl`). */
  url: string;
  token: TokenSource;
  /** Timeout of `hello` and `post` replies. Default 30 s. A `pull` has none: the hub ends it at its long-poll. */
  requestTimeoutMs?: number;
  /** Timeout of the WebSocket handshake. Default 15 s. */
  connectTimeoutMs?: number;
  /**
   * A connection that receives nothing (no frame, ping or pong) for this long is terminated, so a
   * half-open socket does not hold a pull forever. The agent pings every third of it. Default 75 s
   * (2.5 x the hub's 30 s heartbeat).
   */
  idleTimeoutMs?: number;
  logger?: AgentLogger;
};

/** Most bytes of a refused upgrade's body read for its error body. */
const MAX_REFUSAL_BODY = 64 * 1024;

/** Errors of upgrades the server answered with a plain HTTP response (for `autoTransport`). */
const refusals = new WeakSet<TransportError>();
/** A socket reset before an HTTP status or a successful upgrade. */
const closedUpgrades = new WeakSet<TransportError>();
export const isClosedUpgrade = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && closedUpgrades.has(e as TransportError);
/** True when `e` is a WebSocket upgrade the server refused with an HTTP response. Internal. */
export const isRefusedUpgrade = (e: unknown): e is TransportError =>
  typeof e === 'object' && e !== null && refusals.has(e as TransportError);

type Expect = 'welcome' | 'commands' | 'ack';
type Pending = { expect: Expect; resolve(frame: HubFrame): void; reject(e: unknown): void };
type Conn = { ws: WebSocket; pending: Map<string, Pending>; closed: boolean; version: ProtocolVersion };

const toText = (data: RawData): string =>
  Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as Buffer).toString('utf8');

/** The frame minus its envelope (`v`, `t`, `id`): exactly the HTTP body of the same operation. */
function bodyOf<T>(frame: HubFrame): T {
  const body: Record<string, unknown> = { ...frame };
  delete body.v;
  delete body.t;
  delete body.id;
  return body as T;
}

/**
 * The agent API over one WebSocket (`hello` / `pull` / `reports` frames, replies matched by `id`).
 * `hello` opens a new connection; when it closes, pending calls reject `unavailable` and later calls
 * fail `unavailable` until the next `hello`. `close()` (or a newer `hello`) also ends a handshake in
 * progress: its `hello` rejects `unavailable` at once.
 */
export function wsTransport(opts: WsTransportOptions): AgentTransport {
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 75_000;
  const logger = opts.logger ?? silentLogger;
  let conn: Conn | null = null;
  /** Bumped by every `hello` and `close()`: a connection opened for an older one is dropped. */
  let epoch = 0;
  /** Fails the handshake in progress (a later `hello` or `close()` does not wait for it). */
  let abortHandshake: ((e: TransportError) => void) | null = null;

  function drop(c: Conn, error: TransportError): void {
    if (!c.closed) {
      c.closed = true;
      for (const p of [...c.pending.values()]) p.reject(error);
      c.pending.clear();
    }
    if (conn === c) conn = null;
  }

  function onMessage(c: Conn, text: string): void {
    const raw = tryJson(text);
    const decoded = parseHubFrame(raw);
    if (decoded.kind === 'unknown') {
      logger.warn('uncage agent: unknown hub frame type ignored', { type: decoded.type });
      return;
    }
    if (decoded.kind === 'invalid') {
      const id = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).id : undefined;
      const p = typeof id === 'string' ? c.pending.get(id) : undefined;
      logger.warn('uncage agent: malformed hub frame', { error: decoded.error });
      p?.reject(unavailable(`Malformed hub frame: ${decoded.error}`));
      return;
    }
    const frame = decoded.value;
    const p = frame.id !== undefined ? c.pending.get(frame.id) : undefined;
    if (!p) {
      if (frame.t === 'error') logger.warn('uncage agent: hub error frame', { status: frame.status, code: frame.error.code });
      return;
    }
    if (frame.t === 'error') p.reject(errorFromStatus(frame.status, frame.error));
    else if (frame.t !== p.expect) p.reject(unavailable(`Expected a ${p.expect} frame, got ${frame.t}`));
    else p.resolve(frame);
  }

  /** Liveness: anything received resets the idle timer; on expiry the socket is terminated (-> close). */
  function watch(ws: WebSocket): void {
    let idle: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        logger.warn('uncage agent: hub connection idle, terminating', { idleTimeoutMs });
        ws.terminate();
      }, idleTimeoutMs);
    };
    const ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, Math.max(1, Math.floor(idleTimeoutMs / 3)));
    reset();
    ws.on('message', reset);
    ws.on('ping', reset);
    ws.on('pong', reset);
    ws.once('close', () => {
      clearTimeout(idle);
      clearInterval(ping);
    });
  }

  function connect(token: string, version: ProtocolVersion): Promise<Conn> {
    return new Promise<Conn>((resolve, reject) => {
      const ws = new WebSocket(opts.url, {
        headers: { authorization: `Bearer ${token}` },
        // The machine token never follows a redirect (the `ws` default, stated; review A6/B9).
        followRedirects: false,
        handshakeTimeout: connectTimeoutMs,
      });
      let settled = false;
      const fail = (e: TransportError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortHandshake === fail) abortHandshake = null;
        reject(e);
        if (ws.readyState !== ws.CLOSED) ws.terminate();
      };
      const timer = setTimeout(() => fail(unavailable('WebSocket handshake timed out')), connectTimeoutMs);
      abortHandshake = fail;
      let receivedResponse = false;
      ws.on('error', (cause: NodeJS.ErrnoException) => {
        const error = unavailable('WebSocket connection failed', cause);
        if (!settled && !receivedResponse && cause.code === 'ECONNRESET') closedUpgrades.add(error);
        fail(error);
      });
      ws.once('close', (code) => fail(unavailable(`WebSocket closed during the handshake (${code})`)));
      ws.once('unexpected-response', (_req, res) => {
        receivedResponse = true;
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        const refused = () => {
          const e = errorFromStatus(status, tryJson(Buffer.concat(chunks).toString('utf8')));
          refusals.add(e);
          fail(e);
        };
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_REFUSAL_BODY) chunks.push(chunk);
        });
        res.once('end', refused);
        res.once('error', refused);
        res.once('aborted', refused);
      });
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortHandshake === fail) abortHandshake = null;
        const c: Conn = { ws, pending: new Map(), closed: false, version };
        watch(ws);
        ws.on('message', (data) => onMessage(c, toText(data)));
        ws.on('close', (code) => drop(c, unavailable(`WebSocket closed (${code})`)));
        resolve(c);
      });
    });
  }

  function request(c: Conn | null, frame: Record<string, unknown>, expect: Expect, timeoutMs?: number, signal?: AbortSignal): Promise<HubFrame> {
    return new Promise<HubFrame>((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal));
      if (!c || c.closed) return reject(unavailable('Not connected: call hello first'));
      const id = crypto.randomUUID();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => p.reject(abortReason(signal!));
      const done = () => {
        c.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const p: Pending = {
        expect,
        resolve: (f) => (done(), resolve(f)),
        reject: (e) => (done(), reject(e)),
      };
      c.pending.set(id, p);
      if (timeoutMs !== undefined) timer = setTimeout(() => p.reject(unavailable(`No ${expect} within ${timeoutMs} ms`)), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      c.ws.send(JSON.stringify({ ...frame, v: c.version, id }), (err) => {
        if (err) p.reject(unavailable('WebSocket send failed', err));
      });
    });
  }

  function closeConn(c: Conn | null, reason: string): void {
    if (!c) return;
    drop(c, unavailable(`Transport ${reason}`));
    if (c.ws.readyState === c.ws.OPEN || c.ws.readyState === c.ws.CONNECTING) c.ws.close(1000, reason);
  }

  return {
    kind: 'ws',
    async hello(hello) {
      const mine = ++epoch;
      abortHandshake?.(unavailable('Superseded by another hello'));
      closeConn(conn, 'reconnecting');
      const token = await resolveToken(opts.token);
      if (mine !== epoch) throw unavailable('Superseded by another hello or close');
      const c = await connect(token, hello.protocol.max);
      if (mine !== epoch) {
        closeConn(c, 'closed');
        throw unavailable('Superseded by another hello or close');
      }
      conn = c;
      try {
        const welcome = bodyOf<AgentHelloResponse>(await request(c, { ...hello, t: 'hello' }, 'welcome', requestTimeoutMs));
        c.version = welcome.protocol;
        return welcome;
      } catch (e) {
        // The hub ends a channel whose hello failed; do not wait for it.
        closeConn(c, 'hello failed');
        throw e;
      }
    },
    async pull(after, signal) {
      return (await request(conn, { t: 'pull', after }, 'commands', undefined, signal) as CommandsFrame).commands;
    },
    async post(from, reports) {
      return bodyOf<AgentReportsResponse>(await request(conn, { t: 'reports', from, reports }, 'ack', requestTimeoutMs));
    },
    async close() {
      epoch++;
      abortHandshake?.(unavailable('Transport closed during the handshake'));
      closeConn(conn, 'closed');
    },
  };
}
