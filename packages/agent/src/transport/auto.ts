import type { AgentLogger } from '../logger.js';
import { httpTransport } from './http.js';
import type { AgentTransport, TokenSource } from './types.js';
import { isClosedUpgrade, isRefusedUpgrade, wsTransport } from './ws.js';

export type AutoTransportOptions = {
  /** The hub's base URL including its base path, e.g. `https://site.example/uncage`. */
  hubUrl: string;
  /** Default `defaultWsUrl(hubUrl)`. */
  wsUrl?: string;
  token: TokenSource;
  fetch?: typeof fetch;
  /** Passed to both transports. */
  requestTimeoutMs?: number;
  /** HTTP pull timeout (see `httpTransport`). */
  pullTimeoutMs?: number;
  /** WebSocket handshake timeout (see `wsTransport`). */
  connectTimeoutMs?: number;
  /** WebSocket idle timeout (see `wsTransport`). */
  idleTimeoutMs?: number;
  logger?: AgentLogger;
  /** After falling back to HTTP, how long before a `hello` tries WebSocket again. Default 5 min. */
  retryWsAfterMs?: number;
};

/** The agent WebSocket URL of a hub base URL: `http` -> `ws`, `https` -> `wss`, plus `/agent/ws`. */
export function defaultWsUrl(hubUrl: string): string {
  const url = new URL(hubUrl);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/agent/ws`;
  return url.toString();
}

/** Refused-upgrade statuses that mean "this server does not offer WebSocket". */
const WS_NOT_OFFERED: ReadonlySet<number> = new Set([404, 405, 426, 501]);

/** Drops undefined values (exactOptionalPropertyTypes). */
const defined = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * WebSocket when the server offers it, else HTTP. `hello` tries WebSocket first; an upgrade the
 * server refuses with 404, 405, 426 or 501 (WebSocket not offered) switches to HTTP, and WebSocket
 * is tried again on a `hello` at least `retryWsAfterMs` later. Any other failure (401, 503, network)
 * is thrown, except for a socket reset before the upgrade response: the agent tries HTTP and
 * switches only after its hello succeeds. `kind` is the transport in use.
 */
export function autoTransport(opts: AutoTransportOptions): AgentTransport {
  const retryWsAfterMs = opts.retryWsAfterMs ?? 300_000;
  const shared = defined({ requestTimeoutMs: opts.requestTimeoutMs });
  const ws = wsTransport({
    url: opts.wsUrl ?? defaultWsUrl(opts.hubUrl),
    token: opts.token,
    ...shared,
    ...defined({ connectTimeoutMs: opts.connectTimeoutMs, idleTimeoutMs: opts.idleTimeoutMs, logger: opts.logger }),
  });
  const http = httpTransport({
    hubUrl: opts.hubUrl,
    token: opts.token,
    ...shared,
    ...defined({ fetch: opts.fetch, pullTimeoutMs: opts.pullTimeoutMs }),
  });
  let current: AgentTransport = ws;
  /** When WebSocket was last refused (ms epoch); null while it is in use. */
  let refusedAt: number | null = null;

  return {
    get kind() {
      return current.kind;
    },
    async hello(req) {
      if (refusedAt !== null && Date.now() - refusedAt < retryWsAfterMs) return http.hello(req);
      try {
        const res = await ws.hello(req);
        current = ws;
        refusedAt = null;
        return res;
      } catch (e) {
        if (isClosedUpgrade(e)) {
          const res = await http.hello(req);
          refusedAt = Date.now();
          current = http;
          return res;
        }
        if (!isRefusedUpgrade(e) || e.status === undefined || !WS_NOT_OFFERED.has(e.status)) {
          // WebSocket is offered (or the hub is down): stay on it; the next hello tries it again.
          current = ws;
          refusedAt = null;
          throw e;
        }
        refusedAt = Date.now();
        current = http;
        return http.hello(req);
      }
    },
    pull: (after, signal) => current.pull(after, signal),
    post: (from, reports) => current.post(from, reports),
    async close() {
      await Promise.all([ws.close(), http.close()]);
    },
  };
}
