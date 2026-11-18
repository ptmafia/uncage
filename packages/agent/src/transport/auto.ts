import { httpTransport } from './http.js';
import type { AgentTransport, TokenSource } from './types.js';
import { isRefusedUpgrade, wsTransport } from './ws.js';

export type AutoTransportOptions = {
  /** The hub's base URL including its base path, e.g. `https://site.example/uncage`. */
  hubUrl: string;
  /** Default `defaultWsUrl(hubUrl)`. */
  wsUrl?: string;
  token: TokenSource;
  fetch?: typeof fetch;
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

/**
 * WebSocket when the server offers it, else HTTP. `hello` tries WebSocket first; an upgrade the
 * server refuses with a non-401 HTTP status (404, 405, 426, 501, ...) switches to HTTP, and WebSocket
 * is tried again on a `hello` at least `retryWsAfterMs` later. `kind` is the transport in use.
 */
export function autoTransport(opts: AutoTransportOptions): AgentTransport {
  const retryWsAfterMs = opts.retryWsAfterMs ?? 300_000;
  const ws = wsTransport({ url: opts.wsUrl ?? defaultWsUrl(opts.hubUrl), token: opts.token });
  const http = httpTransport({ hubUrl: opts.hubUrl, token: opts.token, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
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
        if (!isRefusedUpgrade(e) || e.status === 401) throw e;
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
