import type { Command } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';
import { defineTool, type ToolContext } from './tools.js';

const AT = '2026-11-16T00:00:00.000Z';
const TOKEN = 'tok_m1';
const machine = {
  id: 'm1', userId: 'u1', name: 'mac', os: 'darwin', agentVersion: '1.0.0',
  protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT,
};

let store: HubStore;
let bus: Bus;
let now: Date;
let hubs: Hub[];
let echo: ReturnType<typeof vi.fn<(input: { q: string }, ctx: ToolContext) => Promise<unknown>>>;

const echoTool = () =>
  defineTool({
    name: 'echo',
    description: 'Echo the query',
    input: z.object({ q: z.string() }),
    handler: (input, ctx) => echo(input, ctx),
  });

const make = (over: Partial<HubOptions> = {}) => {
  const hub = createHub({
    publicUrl: 'https://site.test', getUser: async () => null, store, bus, now: () => now,
    tools: [echoTool()], nodeId: 'node-a', ...over,
  });
  hubs.push(hub);
  return hub;
};

beforeEach(async () => {
  store = await pgliteHubStore({});
  bus = memoryBus();
  now = new Date('2026-11-16T12:00:00.000Z');
  hubs = [];
  echo = vi.fn(async (input: { q: string }) => ({ echoed: input.q }));
  await insertMachineWithToken(store, TOKEN, machine);
  await store.tx(async (t) => {
    await t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
    await t.insertRun({ id: 'r1', sessionId: 's1', state: 'running', createdAt: AT, tools: ['echo', 'gone'] });
  });
});
afterEach(async () => {
  for (const h of hubs) await h.close();
  await store.close();
});

const post = async (hub: Hub, from: number, reports: unknown[]) => {
  const res = await hub.handle(
    new Request('https://site.test/uncage/agent/reports', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, reports }),
    }),
  );
  expect(res!.status).toBe(200);
  return (await res!.json()) as { cursor: number; skipped: number };
};
const call = (seq: number, toolCallId: string, name = 'echo', input: unknown = { q: 'hi' }) => ({
  seq, at: AT, kind: 'toolCall', toolCallId, sessionId: 's1', runId: 'r1', name, input,
});
const event = (seq: number) => ({ seq, at: AT, kind: 'event', sessionId: 's1', type: 'message.delta', payload: { messageId: 'x', chunkIndex: seq, text: 't' } });
const toolResults = async (): Promise<Command[]> =>
  (await store.tx((t) => t.readCommands('m1', 0, 100))).filter((c) => c.op === 'toolResult');

describe('site tools', () => {
  it('a tool call runs its handler once even when reported twice', async () => {
    const a = make();
    const b = make({ nodeId: 'node-b' });
    const machineHints: number[] = [];
    bus.subscribe({ kind: 'machine', id: 'm1' }, (seq) => machineHints.push(seq));
    await post(a, 0, [call(1, 'tc1')]);
    // the same call again under a new seq, a replay of the old seq, and a second node ingesting
    await Promise.all([post(a, 1, [call(2, 'tc1')]), post(b, 0, [call(1, 'tc1'), call(2, 'tc1'), call(3, 'tc1')])]);
    await Promise.all(hubs.map((h) => h.idle()));

    expect(echo).toHaveBeenCalledTimes(1);
    const [input, ctx] = echo.mock.calls[0]!;
    expect(input).toEqual({ q: 'hi' });
    expect(ctx).toMatchObject({ user: { id: 'u1' }, sessionId: 's1', runId: 'r1' });
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
    expect(ctx.signal.aborted).toBe(false);
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: 'tool:tc1', args: { toolCallId: 'tc1', ok: true, result: { echoed: 'hi' } } });
    expect(machineHints).toContain(results[0]!.seq);
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', outcome: { ok: true, result: { echoed: 'hi' } } });
  });

  it('an unoffered tool is refused with tool_not_offered', async () => {
    const hub = make();
    // `nope` was not offered to the run; `gone` was offered but no longer registered on this hub
    await post(hub, 0, [call(1, 'tc1', 'nope'), call(2, 'tc2', 'gone')]);
    await hub.idle();
    expect(echo).not.toHaveBeenCalled();
    const results = await toolResults();
    expect(results.map((c) => c.id)).toEqual(['tool:tc1', 'tool:tc2']);
    for (const c of results) {
      expect(c.args).toMatchObject({ ok: false, error: { code: 'tool_not_offered' } });
    }
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', outcome: { ok: false, error: { code: 'tool_not_offered' } } });
  });

  it('invalid input completes with invalid_request without calling the handler', async () => {
    const hub = make();
    await post(hub, 0, [call(1, 'tc1', 'echo', { q: 42 })]);
    await hub.idle();
    expect(echo).not.toHaveBeenCalled();
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.args).toMatchObject({ toolCallId: 'tc1', ok: false, error: { code: 'invalid_request' } });
  });

  it('an expired lease is retried on the next ingest', async () => {
    const hub = make();
    await store.tx(async (t) => {
      await t.insertToolCall({ id: 'tc1', sessionId: 's1', runId: 'r1', machineId: 'm1', name: 'echo', input: { q: 'late' }, state: 'pending', createdAt: AT });
      // a node that claimed the call and died
      await t.claimToolCall('m1', 'tc1', 'dead-node', new Date(now.getTime() + 60_000).toISOString(), now.toISOString());
    });
    await post(hub, 0, [event(1)]);
    await hub.idle();
    expect(echo).not.toHaveBeenCalled(); // lease still held

    now = new Date(now.getTime() + 60_001);
    await post(hub, 1, [event(2)]);
    await hub.idle();
    expect(echo).toHaveBeenCalledTimes(1);
    expect(await toolResults()).toHaveLength(1);
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', claimedBy: 'node-a' });
  });

  it('an orphaned lease is retried by the machine\'s next command poll, without any report', async () => {
    const hub = make({ longPollMs: 1 });
    await store.tx(async (t) => {
      await t.insertToolCall({ id: 'tc1', sessionId: 's1', runId: 'r1', machineId: 'm1', name: 'echo', input: { q: 'late' }, state: 'pending', createdAt: AT });
      await t.claimToolCall('m1', 'tc1', 'dead-node', new Date(now.getTime() + 60_000).toISOString(), now.toISOString());
    });
    now = new Date(now.getTime() + 60_001);
    const res = await hub.handle(
      new Request('https://site.test/uncage/agent/commands?after=0', { headers: { authorization: `Bearer ${TOKEN}` } }),
    );
    expect(res!.status).toBe(200);
    await hub.idle();
    expect(echo).toHaveBeenCalledTimes(1);
    expect(await toolResults()).toHaveLength(1);
  });

  it('a claimant whose lease was taken over cannot complete', async () => {
    const a = make();
    const b = make({ nodeId: 'node-b' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    echo.mockImplementationOnce(async () => {
      await gate;
      return { from: 'a' };
    });
    await post(a, 0, [call(1, 'tc1')]);
    await vi.waitFor(() => expect(echo).toHaveBeenCalledTimes(1));
    now = new Date(now.getTime() + 60_001);
    await post(b, 1, [event(2)]);
    await b.idle();
    expect(echo).toHaveBeenCalledTimes(2);
    release();
    await a.idle();
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.args).toMatchObject({ ok: true, result: { echoed: 'hi' } });
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ claimedBy: 'node-b', outcome: { ok: true, result: { echoed: 'hi' } } });
  });

  it('a throwing handler completes with internal and the error message only', async () => {
    const warnings: unknown[] = [];
    const hub = make({ logger: { warn: (_m, d) => void warnings.push(d) } });
    echo.mockRejectedValueOnce(new Error('db down'));
    await post(hub, 0, [call(1, 'tc1')]);
    await hub.idle();
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.args).toEqual({ toolCallId: 'tc1', ok: false, error: { code: 'internal', message: 'db down' } });
  });

  it('a result with no JSON form is answered internal once and never re-run', async () => {
    const hub = make();
    echo.mockResolvedValueOnce({ n: 1n });
    await post(hub, 0, [call(1, 'tc1')]);
    await hub.idle();
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.args).toEqual({ toolCallId: 'tc1', ok: false, error: { code: 'internal', message: 'Tool result is not JSON-serializable' } });
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done' });
    now = new Date(now.getTime() + 120_000);
    await post(hub, 1, [event(2)]);
    await hub.idle();
    expect(echo).toHaveBeenCalledTimes(1);
    expect(await toolResults()).toHaveLength(1);
  });

  it('a result or input containing NUL / lone surrogates completes once, cleaned', async () => {
    const hub = make();
    echo.mockResolvedValueOnce({ text: 'a\u0000b', bad: '\ud800', ['k\u0000']: 1 });
    await post(hub, 0, [call(1, 'tc1', 'echo', { q: 'q\u0000' })]);
    await hub.idle();
    expect(echo).toHaveBeenCalledWith({ q: 'q\ufffd' }, expect.anything());
    const results = await toolResults();
    expect(results).toHaveLength(1);
    expect(results[0]!.args).toEqual({ toolCallId: 'tc1', ok: true, result: { text: 'a\ufffdb', bad: '\ufffd', ['k\ufffd']: 1 } });
    now = new Date(now.getTime() + 120_000);
    await post(hub, 1, [event(2)]);
    await hub.idle();
    expect(echo).toHaveBeenCalledTimes(1);
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', outcome: { ok: true, result: { text: 'a\ufffdb' } } });
  });

  it('a failed completion transaction is retried once, then left for lease expiry', async () => {
    let failures = 0;
    const flaky: HubStore = {
      shared: store.shared,
      blobs: store.blobs,
      close: () => store.close(),
      tx: (fn) =>
        store.tx((t) =>
          fn({
            ...t,
            completeToolCall: async (...args) => {
              if (failures > 0) {
                failures--;
                throw new Error('connection reset');
              }
              return t.completeToolCall(...args);
            },
          }),
        ),
    };
    const warnings: string[] = [];
    const hub = make({ store: flaky, logger: { warn: (m) => void warnings.push(m) } });
    failures = 1;
    await post(hub, 0, [call(1, 'tc1')]);
    await hub.idle();
    expect(await toolResults()).toHaveLength(1);
    expect(echo).toHaveBeenCalledTimes(1);

    failures = 2;
    await post(hub, 1, [call(2, 'tc2')]);
    await hub.idle();
    expect(await toolResults()).toHaveLength(1);
    expect(await store.tx((t) => t.getToolCall('m1', 'tc2'))).toMatchObject({ state: 'running', claimedBy: 'node-a' });
    expect(warnings).toContain('uncage hub: tool call completion failed; left for lease expiry');
    // after the lease, the next ingest runs it again
    now = new Date(now.getTime() + 60_001);
    await post(hub, 2, [event(3)]);
    await hub.idle();
    expect(echo).toHaveBeenCalledTimes(3);
    expect((await toolResults()).map((c) => c.id)).toEqual(['tool:tc1', 'tool:tc2']);
  });

  it('runs at most 20 handlers at once per hub; the rest run later', async () => {
    const hub = make();
    let inFlight = 0;
    let max = 0;
    let open!: () => void;
    const full = new Promise<void>((r) => (open = r));
    echo.mockImplementation(async (input) => {
      inFlight++;
      max = Math.max(max, inFlight);
      if (inFlight === 20) open();
      await full;
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return { echoed: input.q };
    });
    await post(hub, 0, Array.from({ length: 30 }, (_, i) => call(i + 1, `tc${i}`)));
    await hub.idle();
    expect(max).toBe(20);
    expect(echo).toHaveBeenCalledTimes(30);
    const results = await toolResults();
    expect(results).toHaveLength(30);
    expect(new Set(results.map((c) => c.id)).size).toBe(30);
  });

  it('the handler signal aborts when the lease runs out on the injected clock', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // the injected clock moves 50 s between the claim and the handler start: 10 s of lease left
      const slowClock: HubStore = {
        shared: store.shared,
        blobs: store.blobs,
        close: () => store.close(),
        tx: (fn) =>
          store.tx((t) =>
            fn({
              ...t,
              claimToolCall: async (...args) => {
                const ok = await t.claimToolCall(...args);
                now = new Date(now.getTime() + 50_000);
                return ok;
              },
            }),
          ),
      };
      const hub = make({ store: slowClock });
      let release!: () => void;
      let started!: (s: AbortSignal) => void;
      const signalP = new Promise<AbortSignal>((r) => (started = r));
      echo.mockImplementationOnce(async (_input, ctx) => {
        started(ctx.signal);
        await new Promise<void>((r) => (release = r));
        return null;
      });
      await post(hub, 0, [call(1, 'tc1')]);
      const signal = await signalP;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      release();
      await hub.idle();
    } finally {
      vi.useRealTimers();
    }
  });

  it('background work goes through waitUntil when given', async () => {
    const promises: Promise<unknown>[] = [];
    const hub = make({ waitUntil: (p) => void promises.push(p) });
    await post(hub, 0, [call(1, 'tc1')]);
    expect(promises.length).toBeGreaterThan(0);
    await Promise.all(promises);
    expect(echo).toHaveBeenCalledTimes(1);
    expect(await toolResults()).toHaveLength(1);
  });

  it('startRun records the offered tool names on the run', async () => {
    await store.tx((t) => t.updateSession('s1', { status: 'ready' }));
    await store.tx((t) => t.transitionRun('r1', ['running'], 'completed', AT));
    const hub = make({ getUser: async () => ({ id: 'u1' }) });
    const res = await hub.handle(
      new Request('https://site.test/uncage/api/sessions/s1/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi', idempotencyKey: 'k1' }),
      }),
    );
    expect(res!.status).toBe(202);
    const { run } = (await res!.json()) as { run: { id: string } };
    expect(run).not.toHaveProperty('tools');
    expect((await store.tx((t) => t.getRun(run.id)))!.tools).toEqual(['echo']);
  });

  it('createHub refuses duplicate tool names', () => {
    expect(() => make({ tools: [echoTool(), echoTool()] })).toThrow(/echo/);
  });
});
