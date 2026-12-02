import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkNotBound, finishConnect, type ConnectOptions, type ConnectResult } from './connect.js';
import { hubCall } from './hub-api.js';
import { discoverSite } from './discovery.js';
import { PairError } from './errors.js';

/** How long a loopback pairing waits for the browser by default (10 minutes). */
export const LOOPBACK_TIMEOUT_MS = 600_000;

const b64url = (b: Buffer): string => b.toString('base64url');

const CLOSE_PAGE = 'You can close this tab and return to the terminal.\n';

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * A one-shot loopback callback server on `127.0.0.1:<random port>` (RFC 8252). It answers only
 * `GET /cb` with `Host: 127.0.0.1:<port>` (a page on another name that resolves here, i.e. DNS
 * rebinding, is refused), the expected `state` and a `code`; the first such request wins, gets a
 * plain "You can close this tab" page and the server closes. Everything else gets 4xx.
 */
async function startCallbackServer(state: string): Promise<{ callback: string; code: Promise<string>; close: () => void }> {
  let settle!: (code: string) => void;
  const code = new Promise<string>((resolve) => (settle = resolve));
  let done = false;
  let port = 0;
  const reply = (res: ServerResponse, status: number, text: string) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
    res.end(text);
  };
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    // Only an origin-form target (`/cb?…`); an absolute or malformed one is refused, never parsed loosely.
    const target = req.url ?? '';
    let url: URL;
    try {
      if (!target.startsWith('/') || target.startsWith('//')) throw new TypeError('not an origin-form target');
      url = new URL(target, 'http://127.0.0.1');
    } catch {
      return reply(res, 400, 'Bad request\n');
    }
    if (url.pathname !== '/cb') return reply(res, 404, 'Not found\n');
    if (req.method !== 'GET') return reply(res, 405, 'Method not allowed\n');
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(res, 400, 'Bad request\n');
    const got = url.searchParams.get('state') ?? '';
    const c = url.searchParams.get('code') ?? '';
    if (done || !sameSecret(got, state) || c.length === 0) return reply(res, 400, 'Bad request\n');
    done = true;
    // Stop accepting at once; this response still goes out (`connection: close` ends its socket).
    server.close();
    reply(res, 200, CLOSE_PAGE);
    settle(c);
  };
  // Nothing a request carries may throw out of the listener (that would end the process).
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) reply(res, 400, 'Bad request\n');
      else res.destroy();
    }
  });
  // Malformed HTTP (a bad request line) ends that connection only.
  server.on('clientError', (_e, socket) => socket.destroy());
  const close = () => {
    server.close();
    server.closeIdleConnections();
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return { callback: `http://127.0.0.1:${port}/cb`, code, close };
}

/**
 * Pairs this computer with the site at `o.url` the loopback way (spec §6.5): discovers the hub,
 * starts a one-shot callback server on `127.0.0.1`, opens the site's pair page with a PKCE S256
 * challenge, the callback and a random `state` (32 bytes each), waits for the signed-in user's
 * approval (the hub redirects the browser to the callback with a one-time code), exchanges code +
 * verifier for a machine token, then asks the user to accept the grant (`finishConnect`).
 *
 * Rejects with `PairError`: `already_bound` (this computer is already connected to the site),
 * `timeout` (no approval within `timeoutMs`, default 10 min), `pair_code_invalid`, `pair_rejected`.
 */
export async function connectLoopback(
  o: ConnectOptions & { openBrowser: (url: string) => Promise<void>; timeoutMs?: number },
): Promise<ConnectResult> {
  const fetchFn = o.fetch ?? fetch;
  await checkNotBound(o);
  const site = await discoverSite(o.url, fetchFn);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(32));
  const server = await startCallbackServer(state);
  let timer: NodeJS.Timeout | undefined;
  let code: string;
  try {
    const page = new URL(site.pairPage);
    page.searchParams.set('challenge', challenge);
    page.searchParams.set('callback', server.callback);
    page.searchParams.set('state', state);
    const timeoutMs = o.timeoutMs ?? LOOPBACK_TIMEOUT_MS;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PairError('timeout', `Nobody approved the connection in ${Math.round(timeoutMs / 1000)} s; run the command again.`)),
        timeoutMs,
      );
    });
    // A browser that fails to open ends the wait with its error; one that opened leaves it to the user.
    const opened = o.openBrowser(page.href);
    code = await Promise.race([server.code, timedOut, opened.then(() => timedOut)]);
  } finally {
    clearTimeout(timer);
    server.close();
  }
  const body = await hubCall(fetchFn, `${site.hubUrl}/agent/pair/exchange`, { method: 'POST', body: { code, verifier, name: o.name, os: o.os } });
  return finishConnect(o, site, body);
}
