/**
 * web-chat: the Uncage 1.0 reference site. One Node process on one origin serves
 *
 * - the hub (`@uncage/hub`, PGlite store, agent WebSocket) under `/uncage`,
 * - the UI built by Vite (`dist/`): `/` the chat, `/uncage/pair` the pair page that
 *   `uncage connect <site>` opens, `/machines` the user's computers and the headless ticket flow,
 *   `/uncage/machines/<id>/disconnect` (the link of the hub's connection notice),
 * - a development sign-in: `/login?user=<id>&label=<name>` sets a cookie that `getUser` reads.
 *   Replace it with your own auth; the hub only ever calls `getUser(req)`.
 *
 * `pnpm --filter web-chat build && pnpm --filter web-chat start`, then open the printed URL.
 *
 * Environment: `PORT` (default 3000), `DATA_DIR` (PGlite directory, default `.data`; `memory` keeps
 * nothing), `PUBLIC_URL` (default `http://127.0.0.1:<PORT>`). `WEB_CHAT_TEST_MODE=1` (the e2e suite
 * only) adds `POST /__test/drop-streams`, which cuts every open event stream like a proxy would, and
 * marks the page so the UI logs the events each subscription delivered (`window.__webChat`).
 */
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from '@uncage/hub';
import { attachWebSocket, pgliteHubStore, toNodeHandler } from '@uncage/hub/node';
import type { CapabilityManifest } from '@uncage/protocol';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_URL = process.env.PUBLIC_URL ?? `http://127.0.0.1:${PORT}`;
const DATA_DIR = process.env.DATA_DIR ?? fileURLToPath(new URL('./.data', import.meta.url));
const TEST_MODE = process.env.WEB_CHAT_TEST_MODE === '1';
const DIST = fileURLToPath(new URL('./dist/', import.meta.url));

/**
 * What this site may ask of a connected computer (spec §6.1): its own workspace folder, shell
 * commands inside it, no network beyond the site and the model, and at most the `write` tier
 * (edits files; asks before every command). The user sees and confirms this on the computer.
 */
const CAPABILITIES: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: [] },
  shell: 'workspace',
  tools: [],
  skills: [],
  maxPermission: 'write',
};

// --- Development sign-in (replace with your auth) -------------------------------------------------

const COOKIE = 'web_chat_user';

/** What `getUser` returns: the account id, and the label the pair page shows ("Signed in as …"). */
type HubUser = { id: string; label?: string };

function readCookie(header: string | null | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** The signed-in user from the development cookie, or null. */
function userFrom(cookieHeader: string | null | undefined): HubUser | null {
  const raw = readCookie(cookieHeader, COOKIE);
  if (!raw) return null;
  try {
    const u = JSON.parse(raw) as { id?: unknown; label?: unknown };
    if (typeof u.id !== 'string' || u.id === '') return null;
    return { id: u.id, ...(typeof u.label === 'string' && u.label !== '' && { label: u.label }) };
  } catch {
    return null;
  }
}

/** Only same-site paths after sign-in (never an absolute or protocol-relative URL). */
const safeNext = (next: string | null): string => (next && next.startsWith('/') && !next.startsWith('//') ? next : '/');

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loginPage(next: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in · web-chat</title>
<style>body{font:15px system-ui;background:#f7f4ee;color:#1f1d1a;display:grid;place-items:center;min-height:100vh;margin:0}
form{display:grid;gap:10px;width:300px}input,button{font:inherit;padding:8px 10px;border-radius:8px;border:1px solid #d9d3c7}
button{background:#1f1d1a;color:#fff;border:0;cursor:pointer}</style></head><body>
<form method="get" action="/login"><h1 style="font-size:20px;margin:0 0 6px">Sign in (development)</h1>
<label>User id <input name="user" required autofocus></label><label>Name or email <input name="label"></label>
<input type="hidden" name="next" value="${escapeHtml(next)}"><button>Sign in</button></form></body></html>`;
}

// --- Hub -------------------------------------------------------------------------------------------

const store = await pgliteHubStore(DATA_DIR === 'memory' ? {} : { dataDir: DATA_DIR });
const hub = createHub({
  publicUrl: PUBLIC_URL,
  store,
  getUser: async (req) => userFrom(req.headers.get('cookie')),
  capabilities: CAPABILITIES,
  // This server is the edge: the socket address is the caller (shown next to a new computer).
  clientIp: (req) => req.headers.get('x-web-chat-ip'),
  onMachineConnected: (e) => {
    // A real site emails or notifies the user here, with the disconnect link.
    console.log(`[web-chat] ${e.userId}: computer "${e.machine.name}" connected (${e.via}); not you? ${e.disconnectUrl}`);
  },
});
const hubHandler = toNodeHandler(hub);

// --- Static UI -------------------------------------------------------------------------------------

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
/** Pages the UI renders (the pair and disconnect pages are left to the site by the hub). */
const PAGES = [/^\/$/, /^\/machines$/, /^\/uncage\/pair$/, /^\/uncage\/machines\/[^/]+\/disconnect$/];

async function sendIndex(res: ServerResponse): Promise<void> {
  try {
    let html = await readFile(join(DIST, 'index.html'), 'utf8');
    // Test mode: the UI keeps a log of the events each subscription delivered (`window.__webChat`).
    if (TEST_MODE) html = html.replace('</head>', '<meta name="web-chat-test-mode" content="1" /></head>');
    // The pair page must never be framed (a click-jacked "Connect this computer").
    res.writeHead(200, { 'content-type': TYPES['.html']!, 'content-security-policy': "frame-ancestors 'none'", 'cache-control': 'no-store' });
    res.end(html);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain' }).end('The UI is not built: run `pnpm --filter web-chat build`.\n');
  }
}

async function sendAsset(pathname: string, res: ServerResponse): Promise<void> {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(DIST, rel);
  if (!file.startsWith(DIST)) return void res.writeHead(404).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found\n');
  }
}

// --- Test-only: cut open event streams -------------------------------------------------------------

/** Open SSE responses (tracked only in test mode). */
const streams = new Set<ServerResponse>();
const EVENTS_PATH = /^\/uncage\/api\/sessions\/[^/]+\/events$/;

// --- Server ----------------------------------------------------------------------------------------

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  const path = url.pathname;

  if (TEST_MODE && req.method === 'POST' && path === '/__test/drop-streams') {
    const n = streams.size;
    for (const s of streams) s.destroy();
    streams.clear();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ dropped: n }));
    return;
  }

  if (path === '/login') {
    const user = url.searchParams.get('user');
    const next = safeNext(url.searchParams.get('next'));
    if (!user) {
      res.writeHead(200, { 'content-type': TYPES['.html']! }).end(loginPage(next));
      return;
    }
    const label = url.searchParams.get('label') ?? '';
    const value = encodeURIComponent(JSON.stringify({ id: user, ...(label && { label }) }));
    res.writeHead(302, { location: next, 'set-cookie': `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax` }).end();
    return;
  }
  if (path === '/logout') {
    const next = safeNext(url.searchParams.get('next'));
    res.writeHead(302, { location: `/login?next=${encodeURIComponent(next)}`, 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` }).end();
    return;
  }
  if (path === '/me') {
    const user = userFrom(req.headers.cookie);
    res.writeHead(user ? 200 : 401, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(user ?? { code: 'unauthorized' }));
    return;
  }

  if (path.startsWith('/uncage/') || path === '/uncage' || path === '/.well-known/uncage') {
    req.headers['x-web-chat-ip'] = req.socket.remoteAddress ?? '';
    if (TEST_MODE && EVENTS_PATH.test(path) && (req.headers.accept ?? '').includes('text/event-stream')) {
      streams.add(res);
      res.once('close', () => streams.delete(res));
    }
    // The hub answers its routes; its two site pages fall through to the UI.
    hubHandler(req, res, () => void page(path, req, res));
    return;
  }
  if (PAGES.some((p) => p.test(path))) return page(path, req, res);
  return sendAsset(path, res);
}

/** A UI page: signed-in users get the app, others the sign-in page (and back here after). */
async function page(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!PAGES.some((p) => p.test(path))) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found\n');
  if (!userFrom(req.headers.cookie)) {
    res.writeHead(302, { location: `/login?next=${encodeURIComponent(req.url ?? '/')}` }).end();
    return;
  }
  return sendIndex(res);
}

const server = createServer((req, res) => {
  handle(req, res).catch((e: unknown) => {
    console.error('[web-chat]', e);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  });
});
const detachWs = await attachWebSocket(hub, server);
await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
console.log(`web-chat: ${PUBLIC_URL}/  (sign in: ${PUBLIC_URL}/login?user=ada&label=ada@example.com)`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const s of streams) s.destroy();
  await detachWs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await hub.close();
  await store.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
