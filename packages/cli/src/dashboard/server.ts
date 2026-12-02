import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CliContext } from '../context.js';
import { CliError, errorMessage } from '../output.js';
import type { CommandDeps } from '../commands/shared.js';
import { acceptPending, ActionError, dashboardRuntimes, dashboardState, pendingView, revokeFromPage } from './actions.js';
import { dashboardPage } from './page.js';

/** The largest JSON body an action takes. */
export const MAX_BODY_BYTES = 16 * 1024;

export type Dashboard = {
  /** `http://127.0.0.1:<port>/?k=<token>`: the only way in. */
  url: string;
  port: number;
  close(): Promise<void>;
};

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
} as const;

const sameSecret = (a: string | null, b: string): boolean => {
  if (a === null) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A path segment; a malformed escape is a bad request, not a server error. */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ActionError(400, 'bad_request', 'Malformed path.');
  }
}

/** The request's JSON object body: `content-type: application/json`, at most `MAX_BODY_BYTES`. */
async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') {
    req.resume();
    throw new ActionError(415, 'bad_request', 'Send a JSON body (content-type: application/json).');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw new ActionError(413, 'bad_request', 'The request body is too large.');
    chunks.push(c);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ActionError(400, 'bad_request', 'The request body is not JSON.');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ActionError(400, 'bad_request', 'The request body must be a JSON object.');
  return v as Record<string, unknown>;
}

/**
 * `uncage dashboard`'s server on `127.0.0.1:<port>` (0: a free port). Every request, the page and
 * the API alike, must carry `?k=<token>` (32 random bytes; else 401) and `Host: 127.0.0.1:<port>`
 * (DNS rebinding; else 421). A foreign `Origin` gets 403 on any request; a state change is a POST
 * with this page's own `Origin` (a missing one is refused too) and a JSON body. No cookies, no CORS.
 * The page script runs under a per-response CSP nonce; it has no inline event handlers.
 */
export async function startDashboard(o: { ctx: CliContext; deps: CommandDeps; port?: number }): Promise<Dashboard> {
  const token = randomBytes(32).toString('base64url');
  const { ctx, deps } = o;
  let host = '';
  let self = '';

  const send = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-length': String(Buffer.byteLength(body)), ...headers });
    res.end(body);
  };
  const text = (res: ServerResponse, status: number, body: string) => send(res, status, body, { 'content-type': 'text/plain; charset=utf-8' });
  const json = (res: ServerResponse, status: number, v: unknown) => send(res, status, JSON.stringify(v), { 'content-type': 'application/json; charset=utf-8' });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1 sends its own Host.
    if (req.headers.host !== host) {
      req.resume();
      return text(res, 421, 'Misdirected request');
    }
    const url = new URL(req.url ?? '/', self);
    if (!sameSecret(url.searchParams.get('k'), token)) {
      req.resume();
      return text(res, 401, 'This page needs the link "uncage dashboard" printed. Run it again for a new one.');
    }
    // Another origin (a web page, even another 127.0.0.1 port) never gets anything.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== self) {
      req.resume();
      return text(res, 403, 'Forbidden');
    }
    const method = req.method ?? 'GET';
    if (method === 'GET' || method === 'HEAD') {
      req.resume();
      if (url.pathname === '/') {
        const nonce = randomBytes(16).toString('base64');
        return send(res, 200, dashboardPage(nonce), {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        });
      }
      if (url.pathname === '/api/state') return json(res, 200, await dashboardState(ctx, deps));
      if (url.pathname === '/api/runtimes') return json(res, 200, { runtimes: await dashboardRuntimes(ctx, deps) });
      const pending = /^\/api\/sites\/([^/]+)\/pending$/.exec(url.pathname);
      if (pending) return json(res, 200, await pendingView(ctx, deps, decode(pending[1]!)));
      return json(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    }
    if (method !== 'POST') {
      req.resume();
      return send(res, 405, 'Method not allowed', { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, POST' });
    }
    // State changes: this page's own Origin, never a missing one, and a JSON body (no form post can send one).
    if (origin !== self) {
      req.resume();
      return text(res, 403, 'Forbidden');
    }
    const action = /^\/api\/sites\/([^/]+)\/(accept|revoke)$/.exec(url.pathname);
    if (!action) {
      req.resume();
      return json(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    }
    const body = await jsonBody(req);
    const key = decode(action[1]!);
    if (action[2] === 'accept') return json(res, 200, await acceptPending(ctx, deps, key, body));
    return json(res, 200, await revokeFromPage(ctx, deps, key, body));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof ActionError) return json(res, e.status, { error: { code: e.code, message: e.message } });
      if (e instanceof CliError) return json(res, 500, { error: { code: e.code, message: e.message } });
      json(res, 500, { error: { code: 'internal', message: errorMessage(e) } });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') reject(new CliError('port_in_use', `Port ${o.port} on 127.0.0.1 is in use. Pick another with --port <n>, or leave it out for a free one.`));
      else reject(e);
    });
    server.listen(o.port ?? 0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  host = `127.0.0.1:${port}`;
  self = `http://${host}`;

  let closing: Promise<void> | undefined;
  return {
    url: `${self}/?k=${token}`,
    port,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
