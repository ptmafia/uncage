import { AGENT_WS_CLOSE, DEFAULT_MANIFEST, PROTOCOL, manifestHash } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CHANNEL_INFLIGHT, type AgentChannel } from './agent-channel.js';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const machine = (id: string) => ({
  id, userId: 'u1', name: 'old', os: 'old', agentVersion: '0.0.0',
  protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT,
});

let store: HubStore;
let bus: Bus;
let hub: Hub;
const make = (over: Partial<HubOptions> = {}) =>
  createHub({ publicUrl: 'https://site.test', getUser: async () => null, store, bus, now: () => NOW, ...over });

beforeEach(async () => {
  store = await pgliteHubStore({});
  bus = memoryBus();
  await insertMachineWithToken(store, 'tok_m1', machine('m1'));
  await insertMachineWithToken(store, 'tok_m2', machine('m2'));
  await store.tx((t) =>
    t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT }),
  );
  hub = make();
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

const wsRequest = (token: string | null) =>
  new Request('https://site.test/uncage/agent/ws', { headers: token ? { authorization: `Bearer ${token}` } : {} });

async function open(token = 'tok_m1'): Promise<AgentChannel> {
  const ch = await hub.agentChannel(wsRequest(token));
  if (ch instanceof Response) throw new Error(`expected a channel, got ${ch.status}`);
  return ch;
}

const V = PROTOCOL.max;
const helloBody = { protocol: PROTOCOL, agentVersion: '1.2.3', name: 'laptop', os: 'linux', runtimes: [{ id: 'claude' }] };
const send = async (ch: AgentChannel, frame: unknown) => {
  const r = await ch.receive(JSON.stringify(frame));
  return r === null ? null : (JSON.parse(r) as Record<string, unknown>);
};
const hello = (ch: AgentChannel) => send(ch, { v: V, t: 'hello', id: 'h1', ...helloBody });
const ev = (seq: number) => ({ seq, at: AT, kind: 'event', sessionId: 's1', type: 'message.delta', payload: { messageId: 'x', chunkIndex: seq, text: `t${seq}` } });
/** Resolves to the close result, or 'open' if `closed` has not resolved within `ms`. */
const closedWithin = (ch: AgentChannel, ms = 50) =>
  Promise.race([ch.closed, new Promise<'open'>((r) => setTimeout(() => r('open'), ms))]);

describe('hub.agentChannel', () => {
  it('exposes the normalized basePath', () => {
    expect(hub.basePath).toBe('/uncage');
    expect(make({ basePath: '/x/' }).basePath).toBe('/x');
  });

  it('hello → welcome with the same body as HTTP', async () => {
    await store.tx(async (t) => {
      for (const m of ['m1', 'm2']) {
        await t.appendCommand(m, { id: `c-${m}`, op: 'createSession', args: {}, at: AT });
        await t.advanceReportCursor(m, 0, 3);
      }
    });
    const ch = await open();
    expect(ch.machineId).toBe('m1');
    const welcome = await hello(ch);
    const res = (await hub.handle(
      new Request('https://site.test/uncage/agent/hello', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_m2', 'content-type': 'application/json' },
        body: JSON.stringify(helloBody),
      }),
    ))!;
    const http = (await res.json()) as Record<string, unknown>;
    expect(http).toEqual({ protocol: [1, 0], reportCursor: 3, commandCursorHint: 1, manifest: { version: 1, hash: await manifestHash(DEFAULT_MANIFEST) } });
    expect(welcome).toEqual({ v: [1, 0], t: 'welcome', id: 'h1', ...http });
    expect(await store.tx((t) => t.getMachine('m1'))).toMatchObject({ name: 'laptop', os: 'linux', agentVersion: '1.2.3' });
  });

  it('a pull waits and is answered when a command is appended', async () => {
    await hub.close();
    hub = make({ longPollMs: 5000, pollIntervalMs: 5000 });
    const ch = await open();
    await hello(ch);
    const started = Date.now();
    const pending = send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    setTimeout(() => {
      void (async () => {
        const c = await store.tx((t) => t.appendCommand('m1', { id: 'c1', op: 'cancelRun', args: { runId: 'r1' }, at: AT }));
        await bus.notify({ kind: 'machine', id: 'm1' }, c.seq);
      })();
    }, 50);
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(500);
    expect(r).toEqual({ v: [1, 0], t: 'commands', id: 'p1', commands: [{ seq: 1, id: 'c1', op: 'cancelRun', args: { runId: 'r1' }, at: AT }] });
  });

  it('a commands frame marks a startRun whose run left queued stale', async () => {
    await store.tx(async (t) => {
      await t.insertRun({ id: 'r1', sessionId: 's1', state: 'completed', createdAt: AT, endedAt: AT, tools: [] });
      await t.appendCommand('m1', { id: 'c1', op: 'startRun', args: { sessionId: 's1', runId: 'r1' }, at: AT });
    });
    const ch = await open();
    await hello(ch);
    expect(await send(ch, { v: V, t: 'pull', id: 'p1', after: 0 })).toMatchObject({
      t: 'commands',
      commands: [{ seq: 1, id: 'c1', op: 'startRun', stale: true }],
    });
    ch.close();
  });

  it('pull and reports run concurrently on one channel', async () => {
    await hub.close();
    hub = make({ longPollMs: 5000, pollIntervalMs: 5000 });
    const ch = await open();
    await hello(ch);
    let pulled = false;
    const pull = send(ch, { v: V, t: 'pull', id: 'p1', after: 0 }).then((r) => ((pulled = true), r));
    const ack = await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: [ev(1), ev(2)] });
    expect(ack).toEqual({ v: [1, 0], t: 'ack', id: 'r1', cursor: 2, skipped: 0 });
    expect(pulled).toBe(false);
    ch.close();
    expect(await pull).toBeNull();
  });

  it('a request before hello is an error and closes 1008', async () => {
    const ch = await open();
    const r = await send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    expect(r).toMatchObject({ v: [1, 0], t: 'error', id: 'p1', status: 400, error: { code: 'invalid_request' } });
    expect(await closedWithin(ch)).toEqual({ code: AGENT_WS_CLOSE.policy, reason: expect.any(String) });
    expect(await hello(ch)).toBeNull();
  });

  it('a frame sent right behind hello waits for the welcome', async () => {
    await hub.close();
    hub = make({ longPollMs: 1 });
    const ch = await open();
    const [w, r] = await Promise.all([hello(ch), send(ch, { v: V, t: 'pull', id: 'p1', after: 0 })]);
    expect(w).toMatchObject({ t: 'welcome' });
    expect(r).toEqual({ v: [1, 0], t: 'commands', id: 'p1', commands: [] });
  });

  it('a failed hello answers error 409 and closes 1008', async () => {
    const ch = await open();
    const r = await send(ch, { v: V, t: 'hello', id: 'h1', ...helloBody, protocol: { min: [9, 0], max: [9, 0] } });
    expect(r).toMatchObject({ t: 'error', id: 'h1', status: 409, error: { code: 'incompatible_protocol' } });
    expect(await closedWithin(ch)).toMatchObject({ code: 1008 });
  });

  it('unknown frame types get no reply and keep the channel open', async () => {
    const warn = vi.fn();
    await hub.close();
    hub = make({ logger: { warn } });
    const ch = await open();
    await hello(ch);
    expect(await send(ch, { v: V, t: 'futureThing', id: 'x1', stuff: 1 })).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unknown/i), expect.objectContaining({ type: 'futureThing' }));
    expect(await closedWithin(ch)).toBe('open');
    expect(await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: [ev(1)] })).toMatchObject({ t: 'ack', cursor: 1 });
  });

  it('malformed frames after hello answer error 400 and keep the channel open', async () => {
    const ch = await open();
    await hello(ch);
    expect(JSON.parse((await ch.receive('{nope'))!)).toMatchObject({ t: 'error', status: 400 });
    expect(await send(ch, { v: V, t: 'pull', id: 'p1', after: -1 })).toMatchObject({ t: 'error', id: 'p1', status: 400 });
    expect(await send(ch, { v: V, t: 'pull', id: 'p2', after: 2 ** 53 })).toMatchObject({ t: 'error', id: 'p2', status: 400 });
    expect(await closedWithin(ch)).toBe('open');
  });

  it('revoked machine: error 401 then close 4401', async () => {
    const ch = await open();
    await hello(ch);
    await store.tx((t) => t.updateMachine('m1', { revokedAt: NOW.toISOString() }));
    const r = await send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    expect(r).toMatchObject({ t: 'error', id: 'p1', status: 401, error: { code: 'machine_revoked' } });
    expect(await closedWithin(ch)).toMatchObject({ code: AGENT_WS_CLOSE.revoked });
  });

  it('touches presence on every request', async () => {
    let now = NOW;
    await hub.close();
    hub = make({ now: () => now, longPollMs: 1 });
    const ch = await open();
    await hello(ch);
    now = new Date(NOW.getTime() + 60_000);
    await send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    expect((await store.tx((t) => t.getMachine('m1')))!.lastSeenAt).toBe(now.toISOString());
  });

  it('hub.close() resolves closed with 1001 and ends pending pulls', async () => {
    await hub.close();
    hub = make({ longPollMs: 10_000, pollIntervalMs: 10_000 });
    const ch = await open();
    await hello(ch);
    const order: string[] = [];
    const pull = ch.receive(JSON.stringify({ v: V, t: 'pull', id: 'p1', after: 0 })).then((r) => (order.push('reply'), r && (JSON.parse(r) as unknown)));
    void ch.closed.then(() => order.push('closed'));
    const started = Date.now();
    await hub.close();
    expect(await pull).toEqual({ v: [1, 0], t: 'commands', id: 'p1', commands: [] });
    expect(await ch.closed).toEqual({ code: AGENT_WS_CLOSE.goingAway, reason: expect.any(String) });
    expect(order).toEqual(['reply', 'closed']);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await send(ch, { v: V, t: 'pull', id: 'p2', after: 0 })).toBeNull();

    const refused = await hub.agentChannel(wsRequest('tok_m1'));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(503);
    expect((refused as Response).headers.get('retry-after')).toBe('1');
  });

  it('close() aborts in-flight pulls', async () => {
    await hub.close();
    hub = make({ longPollMs: 10_000, pollIntervalMs: 10_000 });
    const ch = await open();
    await hello(ch);
    const started = Date.now();
    const pull = send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    setTimeout(() => ch.close(), 30);
    expect(await pull).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    await ch.closed;
  });

  it('bad token answers a 401 Response', async () => {
    for (const token of [null, 'nope']) {
      const res = await hub.agentChannel(wsRequest(token));
      expect(res).toBeInstanceOf(Response);
      expect((res as Response).status).toBe(401);
      expect(((await (res as Response).json()) as { code: string }).code).toBe('unauthorized');
    }
  });

  it('a reports frame with a gap answers error 409 with details.cursor', async () => {
    const ch = await open();
    await hello(ch);
    await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: [ev(1), ev(2)] });
    const r = await send(ch, { v: V, t: 'reports', id: 'r2', from: 5, reports: [ev(6)] });
    expect(r).toMatchObject({ t: 'error', id: 'r2', status: 409, error: { code: 'invalid_request', details: { cursor: 2 } } });
    expect(await closedWithin(ch)).toBe('open');
  });

  it('a reports frame over MAX_REPORTS answers error 413', async () => {
    const ch = await open();
    await hello(ch);
    const r = await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: Array.from({ length: 1001 }, (_, i) => ev(i + 1)) });
    expect(r).toMatchObject({ t: 'error', id: 'r1', status: 413 });
  });

  it('a 4401 close aborts a concurrent pending pull', async () => {
    await hub.close();
    hub = make({ longPollMs: 10_000, pollIntervalMs: 10_000 });
    const ch = await open();
    await hello(ch);
    const started = Date.now();
    const pull = send(ch, { v: V, t: 'pull', id: 'p1', after: 0 });
    await new Promise((r) => setTimeout(r, 30));
    await store.tx((t) => t.updateMachine('m1', { revokedAt: NOW.toISOString() }));
    expect(await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: [ev(1)] })).toMatchObject({ status: 401 });
    expect(await pull).toEqual({ v: [1, 0], t: 'commands', id: 'p1', commands: [] });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await ch.closed).toMatchObject({ code: AGENT_WS_CLOSE.revoked });
  });

  it('frames during a pending close get no reply', async () => {
    const ch = await open();
    await hello(ch);
    await store.tx((t) => t.updateMachine('m1', { revokedAt: NOW.toISOString() }));
    // Hold the next store transaction, so frame A stays in flight while frame B ends the channel.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let hold = true;
    const tx = store.tx.bind(store);
    vi.spyOn(store, 'tx').mockImplementation(((fn: Parameters<HubStore['tx']>[0]) => {
      if (!hold) return tx(fn);
      hold = false;
      return gate.then(() => tx(fn));
    }) as HubStore['tx']);
    const a = send(ch, { v: V, t: 'reports', id: 'a', from: 0, reports: [ev(1)] });
    await vi.waitFor(() => expect(hold).toBe(false));
    expect(await send(ch, { v: V, t: 'pull', id: 'b', after: 0 })).toMatchObject({ t: 'error', id: 'b', status: 401 });
    // ended 4401, but `closed` waits for frame A: a new frame meanwhile gets nothing back
    expect(await closedWithin(ch)).toBe('open');
    expect(await send(ch, { v: V, t: 'pull', id: 'c', after: 0 })).toBeNull();
    release();
    expect(await a).toMatchObject({ t: 'error', id: 'a', status: 401 });
    expect(await ch.closed).toMatchObject({ code: AGENT_WS_CLOSE.revoked });
  });

  it('connect and hello look the token up once', async () => {
    let lookups = 0;
    const tx = store.tx.bind(store);
    vi.spyOn(store, 'tx').mockImplementation(((fn: Parameters<HubStore['tx']>[0]) =>
      tx((t) =>
        fn(
          new Proxy(t, {
            get(o, k, r) {
              if (k === 'findMachineByTokenHash') lookups++;
              return Reflect.get(o, k, r) as unknown;
            },
          }),
        ),
      )) as HubStore['tx']);
    const ch = await open();
    expect(await hello(ch)).toMatchObject({ t: 'welcome' });
    expect(lookups).toBe(1);
    // every later request re-checks the token
    await send(ch, { v: V, t: 'reports', id: 'r1', from: 0, reports: [ev(1)] });
    expect(lookups).toBe(2);
    ch.close();
  });

  it(`answers 429 rate_limited over ${MAX_CHANNEL_INFLIGHT} requests in flight`, async () => {
    await hub.close();
    hub = make({ longPollMs: 10_000, pollIntervalMs: 10_000 });
    const ch = await open();
    await hello(ch);
    const pulls = Array.from({ length: MAX_CHANNEL_INFLIGHT }, (_, i) => send(ch, { v: V, t: 'pull', id: `p${i}`, after: 0 }));
    const over = await send(ch, { v: V, t: 'pull', id: 'over', after: 0 });
    expect(over).toMatchObject({ t: 'error', id: 'over', status: 429, error: { code: 'rate_limited' } });
    expect(await closedWithin(ch)).toBe('open');
    ch.close();
    expect(await Promise.all(pulls)).toEqual(pulls.map(() => null));
  });
});
