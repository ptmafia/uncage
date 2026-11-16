import { afterEach, describe, expect, it, vi } from 'vitest';
import { machineAuth } from './auth.js';
import { createHub } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import { memoryBus } from './bus/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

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
