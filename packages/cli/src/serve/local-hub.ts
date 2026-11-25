import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub, type Hub, type HubStore } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';
import type { CapabilityManifest } from '@uncage/protocol';
import { CliError, errorMessage } from '../output.js';

/** The account every Local Mode request acts as. */
export const LOCAL_USER = { id: 'local', label: 'This computer' } as const;
/**
 * The session cookie `GET /login?code=` sets, named by port: browsers send cookies to every port of
 * a host (RFC 6265 §8.5), so each Local Mode server has its own name. Its value is a random session
 * id of this process, never the local token.
 */
export const localCookieName = (port: number): string => `uncage_local_${port}`;
/** How long a sign-in link works (once). */
export const LOGIN_CODE_TTL_MS = 120_000;
/** Where the hub is mounted on the Local Mode origin. */
export const LOCAL_HUB_PATH = '/uncage';

/**
 * The built-in page's Content-Security-Policy: only this origin's own scripts, styles, images and
 * API; nothing inline, no frames, no forms posting elsewhere.
 */
export const LOCAL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

/** The built page (`vite build` of `packages/cli/ui` into `dist/ui`), next to the bundle; from the sources, the package's `dist/ui`. */
export function defaultUiDir(): string {
  const bundled = fileURLToPath(new URL('./ui/', import.meta.url));
  if (existsSync(join(bundled, 'index.html'))) return bundled;
  return fileURLToPath(new URL('../../dist/ui/', import.meta.url));
}

/**
 * The Local Mode secret: `<dataDir>/token` (0600, in a 0700 dir), 32 random bytes base64url, created
 * once and reused. A file found with looser permissions is tightened.
 */
export async function ensureLocalToken(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'token');
  try {
    const token = (await readFile(file, 'utf8')).trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(token)) {
      if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077) !== 0) await chmod(file, 0o600);
      return token;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const token = randomBytes(32).toString('base64url');
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(file, 0o600);
  return token;
}

const sameSecret = (a: string | null | undefined, b: string): boolean => {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookieValue(header: string | null | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function bearer(header: string | null | undefined): string | null {
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  return m ? m[1]! : null;
}

/** Whether a request carries the local token as `Authorization: Bearer` (apps, proxies). */
export function hasLocalToken(headers: { authorization?: string | null }, token: string): boolean {
  return sameSecret(bearer(headers.authorization), token);
}

/** Paths the agent calls with its machine token (or before it has one): no local token needed. */
const agentPath = (path: string): boolean =>
  path === '/.well-known/uncage' || path === `${LOCAL_HUB_PATH}/.well-known/uncage` || path.startsWith(`${LOCAL_HUB_PATH}/agent/`);

export type LocalHubOptions = {
  port: number;
  /** The local token (`ensureLocalToken`). */
  token: string;
  /** The site's capability manifest (served to the agent and accepted locally). */
  manifest: CapabilityManifest;
  /** PGlite data directory; `null` keeps the store in memory (tests). */
  pgliteDir: string | null;
  /** The built page's directory (default `defaultUiDir()`). */
  uiDir?: string;
  /** Hub timing (tests). */
  hub?: { longPollMs?: number; pollIntervalMs?: number };
  /** The clock for sign-in links (tests). */
  now?: () => number;
};

export type LocalHub = {
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  /** `http://127.0.0.1:<port>/uncage`. */
  hubUrl: string;
  /**
   * A new sign-in link, `http://127.0.0.1:<port>/login?code=<code>`: the code is random, works once
   * and for `LOGIN_CODE_TTL_MS`, and is not the local token.
   */
  newLoginUrl(): string;
  port: number;
  hub: Hub;
  store: HubStore;
  close(): Promise<void>;
};

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(
        e.code === 'EADDRINUSE'
          ? new CliError('port_in_use', `Port ${port} is in use; pass --port`)
          : e.code === 'EACCES'
            ? new CliError('port_denied', `Port ${port} cannot be used here (${e.code}); pass --port`)
            : e,
      );
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) => {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(body);
};

const sendJson = (res: ServerResponse, status: number, code: string, message: string) =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify({ code, message }));

const PAGE_STYLE = `body{font:15px/1.5 system-ui,sans-serif;background:#f7f4ee;color:#1f1d1a;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:440px;padding:24px}code{background:#ebe5d9;padding:2px 6px;border-radius:6px}`;

/** A plain page: no script; its own CSP allows only its inline style. */
function notice(res: ServerResponse, status: number, title: string, body: string) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Uncage</title><style>${PAGE_STYLE}</style></head><body><main><h1 style="font-size:20px">${title}</h1><p>${body}</p></main></body></html>`;
  send(res, status, TYPES['.html']!, html, {
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
}

/**
 * The Local Mode server (`uncage serve`): one origin `http://127.0.0.1:<port>` with
 * - the hub (PGlite store, in-process memory bus, the agent WebSocket) at `/uncage`, acting for the
 *   single user `local`: a request carries the local token as `Authorization: Bearer` (apps) or
 *   the session cookie `uncage_local_<port>` (the browser);
 * - `GET /login?code=<code>`: exchanges a one-time sign-in code (`newLoginUrl`) for a new session
 *   (a random id, kept in memory: a restart signs the browser out), set as that cookie (HttpOnly,
 *   SameSite=Strict, Path=/), and redirects to `/`;
 * - the built-in chat page at `/` and its assets (strict CSP), for a signed-in browser.
 *
 * Every request must name this server as its `Host` (`127.0.0.1:<port>` or `localhost:<port>`: no
 * DNS rebinding, else 421) and a present `Origin` must be this origin (else 403). Only the agent's
 * own routes (`/uncage/agent/*`, discovery) do without the local token; the hub checks their
 * machine token. Binds 127.0.0.1 only. A port in use rejects with `CliError('port_in_use')` before
 * the store is opened.
 */
export async function startLocalHub(o: LocalHubOptions): Promise<LocalHub> {
  const sockets = new Set<Socket>();
  const server = createServer();
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await listen(server, o.port);
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const uiDir = o.uiDir ?? defaultUiDir();
  const now = o.now ?? Date.now;
  const cookieName = localCookieName(port);
  /** Sign-in codes not used yet, with when they stop working. */
  const loginCodes = new Map<string, number>();
  /** The browser sessions this process signed in. */
  const sessions = new Set<string>();
  const signedIn = (headers: { authorization?: string | null; cookie?: string | null }): boolean => {
    if (hasLocalToken(headers, o.token)) return true;
    const id = cookieValue(headers.cookie, cookieName);
    return id !== null && sessions.has(id);
  };

  let store: HubStore;
  try {
    if (o.pgliteDir !== null) await mkdir(o.pgliteDir, { recursive: true, mode: 0o700 });
    store = await pgliteHubStore(o.pgliteDir !== null ? { dataDir: o.pgliteDir } : {});
  } catch (e) {
    await new Promise<void>((r) => server.close(() => r()));
    throw new CliError('local_store_failed', `Could not open the Local Mode database in ${o.pgliteDir}: ${errorMessage(e)}`);
  }
  const hub = createHub({
    publicUrl: origin,
    basePath: LOCAL_HUB_PATH,
    store,
    getUser: async (req) => (signedIn({ authorization: req.headers.get('authorization'), cookie: req.headers.get('cookie') }) ? { ...LOCAL_USER } : null),
    capabilities: o.manifest,
    clientIp: () => '127.0.0.1',
    ...(o.hub?.longPollMs !== undefined && { longPollMs: o.hub.longPollMs }),
    ...(o.hub?.pollIntervalMs !== undefined && { pollIntervalMs: o.hub.pollIntervalMs }),
  });
  const hubHandler = toNodeHandler(hub);

  const serveStatic = async (path: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, 'invalid_request', 'Method not allowed');
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return notice(res, 404, 'Not found', 'There is no page here.');
    }
    const rel = path === '/' ? 'index.html' : normalize(decoded).replace(/^[/\\]+/, '');
    const root = uiDir.endsWith(sep) ? uiDir : `${uiDir}${sep}`;
    const file = join(root, rel);
    if (!file.startsWith(root) || rel.split(/[/\\]/).some((p) => p === '..' || p.startsWith('.'))) return notice(res, 404, 'Not found', 'There is no page here.');
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      if (path === '/') return notice(res, 500, 'The page is not built', 'This copy of the Uncage CLI has no built-in page. Use the API, or build it with <code>pnpm --filter @uncage/cli build</code>.');
      return notice(res, 404, 'Not found', 'There is no page here.');
    }
    const html = extname(file) === '.html';
    send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', req.method === 'HEAD' ? '' : body, {
      'content-security-policy': LOCAL_CSP,
      'cache-control': html ? 'no-store' : 'private, max-age=31536000, immutable',
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!hosts.has((req.headers.host ?? '').toLowerCase())) return sendJson(res, 421, 'wrong_host', 'This server only answers as 127.0.0.1');
    const reqOrigin = req.headers.origin;
    if (reqOrigin !== undefined && reqOrigin !== origin && reqOrigin !== `http://localhost:${port}`) {
      return sendJson(res, 403, 'unauthorized', 'Cross-origin request refused');
    }
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;

    if (path === '/login') {
      if (req.method !== 'GET') return sendJson(res, 405, 'invalid_request', 'Method not allowed');
      const code = url.searchParams.get('code');
      const expires = code !== null ? loginCodes.get(code) : undefined;
      if (code !== null) loginCodes.delete(code);
      if (expires === undefined || now() >= expires) {
        return notice(
          res,
          401,
          'This sign-in link does not work',
          'A sign-in link works once, for 2 minutes. Press Enter in the terminal where <code>uncage serve</code> runs for a new one.',
        );
      }
      const session = randomBytes(32).toString('base64url');
      sessions.add(session);
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        location: '/',
        'cache-control': 'no-store',
        'set-cookie': `${cookieName}=${session}; Path=/; HttpOnly; SameSite=Strict`,
      });
      res.end();
      return;
    }
    if (agentPath(path)) return void hubHandler(req, res, () => sendJson(res, 404, 'not_found', 'Not found'));

    if (!signedIn({ authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null })) {
      if (path.startsWith(`${LOCAL_HUB_PATH}/`) || path === LOCAL_HUB_PATH) return sendJson(res, 401, 'unauthorized', 'The local token is missing; see uncage serve --print-token');
      return notice(res, 401, 'Sign in to Uncage Local', 'Open the sign-in link that <code>uncage serve</code> printed in your terminal.');
    }
    if (path.startsWith(`${LOCAL_HUB_PATH}/`) || path === LOCAL_HUB_PATH) {
      return void hubHandler(req, res, () => sendJson(res, 404, 'not_found', 'Not found'));
    }
    return serveStatic(path, req, res);
  };

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, 'internal', 'Something went wrong in uncage serve.');
      else res.destroy();
    });
  });
  const detachWs = await attachWebSocket(hub, server);

  let closing: Promise<void> | undefined;
  return {
    origin,
    hubUrl: `${origin}${LOCAL_HUB_PATH}`,
    newLoginUrl: () => {
      const t = now();
      for (const [c, exp] of loginCodes) if (t >= exp) loginCodes.delete(c);
      const code = randomBytes(32).toString('base64url');
      loginCodes.set(code, t + LOGIN_CODE_TTL_MS);
      return `${origin}/login?code=${code}`;
    },
    port,
    hub,
    store,
    close: () =>
      (closing ??= (async () => {
        await detachWs().catch(() => undefined);
        const closed = new Promise<void>((r) => server.close(() => r()));
        for (const s of sockets) s.destroy();
        await closed;
        await hub.close().catch(() => undefined);
        await store.close().catch(() => undefined);
      })()),
  };
}
