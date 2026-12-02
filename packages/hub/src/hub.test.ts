import { afterEach, describe, expect, it, vi } from 'vitest';
import { machineAuth } from './auth.js';
import { createHub, hubTimings } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import { memoryBus } from './bus/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';
import pkg from '../package.json' with { type: 'json' };

const machine = {
  id: 'm1', userId: 'u1', name: 'mac', os: 'darwin', agentVersion: '1.0.0',
  protocol: [1, 0] as [number, number], createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z',
};
const base = { publicUrl: 'https://site.test', getUser: async () => null };
const shared = { shared: true, tx: async () => { throw new Error('unused'); }, close: async () => {} } as unknown as HubStore;

describe('createHub', () => {
  afterEach(() => vi.useRealTimers());

  it('throws when a shared store has no bus', () => {
    expect(() => createHub({ ...base, store: shared })).toThrow(/bus/);
    expect(() => createHub({ ...base, store: shared, bus: 'poll' })).not.toThrow();
    expect(() => createHub({ ...base, store: shared, bus: memoryBus() })).not.toThrow();
  });

  it('returns null for non-hub paths and 401 for agent routes without a token', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store });
    expect(await hub.handle(new Request('https://site.test/other'))).toBeNull();
    expect(await hub.handle(new Request('https://site.test/uncagex/agent/hello'))).toBeNull();
    for (const [method, path] of [['POST', '/agent/hello'], ['GET', '/agent/commands'], ['POST', '/agent/reports']] as const) {
      const res = await hub.handle(new Request(`https://site.test/uncage${path}`, { method }));
      expect(res?.status).toBe(401);
      expect(((await res!.json()) as { code: string }).code).toBe('unauthorized');
    }
    const res = await hub.handle(
      new Request('https://site.test/uncage/agent/hello', { method: 'POST', headers: { authorization: 'Bearer nope' } }),
    );
    expect(res?.status).toBe(401);
    await hub.close();
    await store.close();
  });

  it('honours basePath and answers 404 inside it', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store, basePath: '/x/hub' });
    expect(await hub.handle(new Request('https://site.test/uncage/agent/hello'))).toBeNull();
    expect((await hub.handle(new Request('https://site.test/x/hub/nope')))?.status).toBe(404);
    expect((await hub.handle(new Request('https://site.test/x/hub/agent/hello')))?.status).toBe(405);
    await store.close();
  });

  it('405 lists the allowed methods', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store });
    const res = (await hub.handle(new Request('https://site.test/uncage/agent/hello', { method: 'PUT' })))!;
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    await hub.close();
    await store.close();
  });

  it('405 joins every allowed method of a path with a comma', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store });
    // GET /api/sessions lists, POST /api/sessions creates.
    const res = (await hub.handle(new Request('https://site.test/uncage/api/sessions', { method: 'DELETE' })))!;
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toMatch(/^(GET, POST|POST, GET)$/);
    await hub.close();
    await store.close();
  });

  it('answers 400 for malformed percent-encoding in a parameter', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store });
    // routes with params arrive in later tasks; exercise the router directly
    const { createRouter } = await import('./http/router.js');
    const r = createRouter('/uncage');
    r.add('GET', '/api/sessions/:id', async () => new Response('ok'));
    const m = r.match(new Request('https://site.test/uncage/api/sessions/%E0%A4%A'));
    expect(m.inBase && m.handler ? (await m.handler({} as never)).status : 0).toBe(400);
    await hub.close();
    await store.close();
  });

  it('starts no timers until a request arrives', () => {
    vi.useFakeTimers();
    const hub = createHub({ ...base, store: shared, bus: 'poll' });
    expect(vi.getTimerCount()).toBe(0);
    void hub.close();
  });

  it('close closes only an internally created bus', async () => {
    const store = await pgliteHubStore({});
    const bus = memoryBus();
    const spy = vi.spyOn(bus, 'close');
    await createHub({ ...base, store, bus }).close();
    expect(spy).not.toHaveBeenCalled();
    await store.close();
  });
});

describe('hub timings', () => {
  it('polls every 1 s only without wake-ups; with a real bus every 15 s', () => {
    expect(hubTimings({}, false)).toEqual({ longPollMs: 25_000, streamMaxMs: 240_000, pollIntervalMs: 1_000 });
    expect(hubTimings({}, true)).toEqual({ longPollMs: 25_000, streamMaxMs: 240_000, pollIntervalMs: 15_000 });
    expect(hubTimings({ pollIntervalMs: 50 }, true).pollIntervalMs).toBe(50);
  });

  it('clamps every interval to at least 1 ms; a non-number takes the default', () => {
    expect(hubTimings({ longPollMs: 0, streamMaxMs: -5, pollIntervalMs: 0.2 }, true)).toEqual({ longPollMs: 1, streamMaxMs: 1, pollIntervalMs: 1 });
    expect(hubTimings({ longPollMs: Number.NaN, pollIntervalMs: Number.POSITIVE_INFINITY }, false)).toEqual({ longPollMs: 25_000, streamMaxMs: 240_000, pollIntervalMs: 1_000 });
  });
});

describe('close', () => {
  it('ends open SSE streams and long-polls promptly', async () => {
    const store = await pgliteHubStore({});
    await insertMachineWithToken(store, 'tok-1', machine);
    await store.tx((t) =>
      t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'x', status: 'ready', settings: {}, lastSeq: 0, createdAt: machine.createdAt }),
    );
    const hub = createHub({ ...base, store, getUser: async () => ({ id: 'u1' }), longPollMs: 60_000, streamMaxMs: 60_000, pollIntervalMs: 60_000 });
    const sse = (await hub.handle(new Request('https://site.test/uncage/api/sessions/s1/events', { headers: { accept: 'text/event-stream' } })))!;
    const sseText = sse.text();
    const browserPoll = hub.handle(new Request('https://site.test/uncage/api/sessions/s1/events?after=0'));
    const agentPoll = hub.handle(new Request('https://site.test/uncage/agent/commands?after=0', { headers: { authorization: 'Bearer tok-1' } }));
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await hub.close();
    const [, b, a] = await Promise.all([sseText, browserPoll, agentPoll]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await b!.json()).toEqual({ events: [] });
    expect(await a!.json()).toEqual({ commands: [] });
    await store.close();
  });
});

describe('close waits for agent operations in flight', () => {
  it('hub.close() resolves only after a slow in-flight reports ingest commits', async () => {
    const inner = await pgliteHubStore({});
    await insertMachineWithToken(inner, 'tok-1', machine);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inIngest = new Promise<void>((r) => (entered = r));
    // The ingest transaction stalls on its cursor move until the gate opens.
    const store: HubStore = {
      ...inner,
      tx: (fn) =>
        inner.tx((t) =>
          fn(
            new Proxy(t, {
              get(target, key, recv) {
                const v = Reflect.get(target, key, recv) as unknown;
                if (key !== 'advanceReportCursor' || typeof v !== 'function') return typeof v === 'function' ? v.bind(target) : v;
                return async (...args: unknown[]) => {
                  entered();
                  await gate;
                  return (v as (...a: unknown[]) => unknown).apply(target, args);
                };
              },
            }),
          ),
        ),
    };
    const hub = createHub({ ...base, store });
    const post = hub.handle(
      new Request('https://site.test/uncage/agent/reports', {
        method: 'POST',
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        body: JSON.stringify({ from: 0, reports: [{ seq: 1, kind: 'event', sessionId: 'nope', type: 'message.delta', at: machine.createdAt, payload: {} }] }),
      }),
    );
    await inIngest;
    let closed = false;
    const closing = hub.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(false);
    release();
    await closing;
    expect(await inner.tx((t) => t.getReportCursor('m1'))).toBe(1);
    expect((await post)?.status).toBe(200);
    await inner.close();
  });
});

describe('machineAuth', () => {
  it('resolves a valid token, rejects unknown, malformed and revoked', async () => {
    const store = await pgliteHubStore({});
    await insertMachineWithToken(store, 'tok-1', machine);
    const req = (h?: string) => new Request('https://x.test/', { headers: h ? { authorization: h } : {} });
    expect((await machineAuth(req('Bearer tok-1'), store))?.id).toBe('m1');
    expect(await machineAuth(req('Bearer tok-2'), store)).toBeNull();
    expect(await machineAuth(req('tok-1'), store)).toBeNull();
    expect(await machineAuth(req(), store)).toBeNull();
    await store.tx((t) => t.updateMachine('m1', { revokedAt: '2026-02-01T00:00:00.000Z' }));
    expect(await machineAuth(req('Bearer tok-1'), store)).toBeNull();
    await store.close();
  });
});

describe('trustedOrigins (extension panels)', () => {
  const EXT = 'chrome-extension://bocaoaanfikfdhmnhipmjpkcepaioapj';
  const user = { publicUrl: 'https://site.test', getUser: async () => ({ id: 'u1' }) };
  const post = (hub: ReturnType<typeof createHub>, path: string, origin: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    hub.handle(new Request(`https://site.test/uncage${path}`, { method: 'POST', headers: { ...headers, origin }, body: '{}' }));
  const upload = { 'x-uncage-upload': '1', 'content-type': 'text/plain', 'x-uncage-filename': 'a.txt' };

  it('a listed origin passes the CSRF guard on browser, upload and pairing POSTs; another origin is refused', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...user, store, trustedOrigins: [EXT] });
    // Past the guard: the route itself answers (404 for a missing run / session, 200 for a ticket).
    expect((await post(hub, '/api/runs/r1/cancel', EXT))?.status).toBe(404);
    expect((await post(hub, '/api/sessions/s1/files', EXT, upload))?.status).toBe(404);
    expect((await post(hub, '/api/pair/tickets', EXT))?.status).toBe(200);
    expect((await post(hub, '/api/runs/r1/cancel', 'https://site.test'))?.status).toBe(404);
    for (const origin of ['chrome-extension://otherextensionidotherextensio', 'https://evil.test', 'null']) {
      expect((await post(hub, '/api/runs/r1/cancel', origin))?.status, origin).toBe(403);
      expect((await post(hub, '/api/sessions/s1/files', origin, upload))?.status, origin).toBe(403);
    }
    await hub.close();
    await store.close();
  });

  it('by default only the site origin passes', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...user, store });
    expect((await post(hub, '/api/runs/r1/cancel', EXT))?.status).toBe(403);
    expect((await post(hub, '/api/sessions/s1/files', EXT, upload))?.status).toBe(403);
    expect((await post(hub, '/api/runs/r1/cancel', 'https://site.test'))?.status).toBe(404);
    await hub.close();
    await store.close();
  });

  it('accepts only exact origins: no wildcards, paths or plain http off localhost', () => {
    for (const bad of ['*', 'chrome-extension://*', 'https://*.site.test', 'https://a.test/path', 'https://a.test/', 'http://evil.test', 'null', 'not a url', 'file:///x']) {
      expect(() => createHub({ ...user, store: shared, bus: 'poll', trustedOrigins: [bad] }), bad).toThrow(/trustedOrigins/);
    }
    for (const ok of [EXT, 'moz-extension://0b3c5d1e-aaaa-bbbb-cccc-111122223333', 'https://app.example.com', 'http://localhost:5173', 'http://127.0.0.1:8080']) {
      expect(() => createHub({ ...user, store: shared, bus: 'poll', trustedOrigins: [ok] }), ok).not.toThrow();
    }
  });

  it('serves install.sh and install.ps1 publicly as text/plain, never cached, for its own origin and version', async () => {
    const store = await pgliteHubStore({});
    const hub = createHub({ ...base, store });
    for (const kind of ['sh', 'ps1'] as const) {
      const res = (await hub.handle(new Request(`https://site.test/uncage/install.${kind}`)))!;
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).toContain(kind === 'sh' ? "SITE_ORIGIN='https://site.test'" : "$SiteOrigin = 'https://site.test'");
      expect(text).toContain(`@uncage/cli@${pkg.version}`);
      expect(text).toContain(`https://site.test/uncage/install.${kind}`);
    }
    expect((await hub.handle(new Request('https://site.test/uncage/install.sh', { method: 'POST' })))?.status).toBe(405);
    await hub.close();
    // A plain-http site that is not on loopback gets no installer.
    const http = createHub({ ...base, publicUrl: 'http://site.test', store });
    expect((await http.handle(new Request('http://site.test/uncage/install.sh')))?.status).toBe(404);
    await http.close();
    await store.close();
  });
});
