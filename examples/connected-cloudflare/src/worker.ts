import type { Hub } from '@uncage/hub';
import { demoLoginAllowed, loginCookie, secretProblem, signUser, userFromRequest, validUserName } from './auth.ts';
import { makeHub, newPool, type Env, type RequestPool } from './hub.ts';

export type { Env } from './hub.ts';

export interface ExecutionContext {
  waitUntil(work: Promise<unknown>): void;
}

const BASE = '/uncage';

/** Preserve a streaming response while its hub and request-local database pool are in use. */
function closeAfterResponse(response: Response, onDone: () => void): Response {
  if (!response.body) {
    onDone();
    return response;
  }
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (!result.done) {
          controller.enqueue(result.value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      onDone();
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        onDone();
      }
    },
  }), response);
}

export function createWorker({ pool: createPool }: { pool(env: Env): RequestPool } = { pool: newPool }) {
  return {
    async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === `${BASE}/agent/ws`) return new Response(null, { status: 404 });
      const problem = secretProblem(env.DEMO_SECRET);
      if (problem) return new Response(problem, { status: 500 });
      if (path === '/login') return login(req, env);
      if (path === '/' && req.method === 'GET') return home(req, env);
      if (path !== '/.well-known/uncage' && path !== BASE && !path.startsWith(`${BASE}/`)) return new Response(null, { status: 404 });

      const pool = createPool(env);
      let hub: Hub | undefined;
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= (async () => {
        try {
          await hub?.close();
        } finally {
          await pool.end();
        }
      })());
      const finish = () => ctx.waitUntil(close().catch((error: unknown) => console.error('Worker hub cleanup failed', error)));
      try {
        hub = await makeHub(env, pool, ctx.waitUntil.bind(ctx));
        const handled = await hub.handle(req);
        const response = handled ?? (path === `${BASE}/pair` ? await pair(hub, req, env) : new Response(null, { status: 404 }));
        return closeAfterResponse(response, finish);
      } catch (error) {
        finish();
        console.error('Worker hub request failed', error);
        return Response.json({ error: { code: 'unavailable', message: 'The hub is temporarily unavailable.' } }, {
          status: 503,
          headers: { 'retry-after': '5' },
        });
      }
    },
    scheduled(_controller: unknown, env: Env, ctx: ExecutionContext): void {
      ctx.waitUntil((async () => {
        const pool = createPool(env);
        try {
          const hub = await makeHub(env, pool, ctx.waitUntil.bind(ctx));
          try {
            await hub.sweep();
          } finally {
            await hub.close();
          }
        } finally {
          await pool.end();
        }
      })());
    },
  };
}

export default createWorker();

const esc = (value: string): string => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return '/';
  const origin = 'https://demo.invalid';
  const next = URL.parse(raw, origin);
  return next?.origin === origin && !next.pathname.startsWith('//') ? `${next.pathname}${next.search}${next.hash}` : '/';
}

function page(title: string, body: string, status = 200): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui;max-width:42rem;margin:3rem auto;padding:0 1rem}label,input,button{font:inherit}pre{overflow:auto}</style>
<h1>${esc(title)}</h1>${body}</html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'cache-control': 'no-store',
    },
  });
}

async function login(req: Request, env: Env): Promise<Response> {
  if (!demoLoginAllowed(req, env.ALLOW_DEMO_LOGIN)) {
    return page('Sign-in disabled', '<p>Configure your own authentication to use this Worker on a public site.</p>', 403);
  }
  if (req.method === 'GET') {
    const next = safeNext(new URL(req.url).searchParams.get('next'));
    return page('Demo sign-in', `<p>Anyone who can reach this demo can use any username.</p>
<form method="post" action="/login"><input type="hidden" name="next" value="${esc(next)}">
<label>Username <input name="username" required autocomplete="username"></label><button>Sign in</button></form>`);
  }
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  if (req.headers.get('origin') !== new URL(env.PUBLIC_URL).origin) return new Response('Cross-site request refused', { status: 403 });
  const form = await req.formData().catch(() => null);
  const username = form?.get('username');
  if (typeof username !== 'string' || !validUserName(username)) return page('Demo sign-in', '<p>Use 1–32 letters, digits, underscores or hyphens.</p>', 400);
  return new Response(null, {
    status: 303,
    headers: { location: safeNext(form?.get('next')), 'set-cookie': loginCookie(await signUser(username, env.DEMO_SECRET), req) },
  });
}

async function home(req: Request, env: Env): Promise<Response> {
  const user = await userFromRequest(req, env.DEMO_SECRET);
  return page('Uncage on Cloudflare Workers', user
    ? `<p>Signed in as <b>${esc(user.label ?? user.id)}</b>.</p>
<p>Run this command on the computer you want to connect, then approve it in your browser.</p>
<pre>uncage connect ${esc(new URL(env.PUBLIC_URL).origin)}</pre><p>The hub's HTTP API is mounted at <code>${BASE}</code>.</p>`
    : '<p><a href="/login">Demo sign-in</a></p>');
}

async function pair(hub: Hub, req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const user = await userFromRequest(req, env.DEMO_SECRET);
  if (!user) return new Response(null, { status: 303, headers: { location: `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}` } });
  const api = new URL(`${BASE}/api/pair`, env.PUBLIC_URL);
  const headers = new Headers(req.headers);
  if (req.method === 'GET') {
    api.search = url.search;
    const response = await hub.handle(new Request(api, { headers }));
    if (!response?.ok) return page('Pairing unavailable', '<p>Start a new pairing request from Uncage on your computer.</p>', response?.status ?? 400);
    const info = await response.json() as { origin: string; manifest: unknown };
    return page('Connect this computer', `<p>Signed in as <b>${esc(user.label ?? user.id)}</b> on ${esc(info.origin)}.</p>
<p>The site requests these capabilities. Your computer will also ask you to confirm them.</p><pre>${esc(JSON.stringify(info.manifest, null, 2))}</pre>
<form method="post"><button>Connect this computer</button></form>`);
  }
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  if (headers.get('origin') !== api.origin) return new Response('Cross-site request refused', { status: 403 });
  api.pathname += '/approve';
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  const body = Object.fromEntries(['challenge', 'callback', 'state'].map((key) => {
    const values = url.searchParams.getAll(key);
    return [key, values.length === 1 ? values[0] : ''];
  }));
  const response = await hub.handle(new Request(api, { method: 'POST', headers, body: JSON.stringify(body) }));
  if (!response?.ok) return page('Pairing unavailable', '<p>Start a new pairing request from Uncage on your computer.</p>', response?.status ?? 400);
  const { redirect } = await response.json() as { redirect: string };
  return new Response(null, { status: 303, headers: { location: redirect, 'cache-control': 'no-store' } });
}
