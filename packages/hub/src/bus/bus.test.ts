import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryBus, pollBus, waitForLog, type LogRef } from './index.js';

const log: LogRef = { kind: 'session', id: 's1' };
type Ev = { seq: number };

function fakeLog() {
  const rows: Ev[] = [];
  return { rows, read: async (after: number) => rows.filter((r) => r.seq > after) };
}

describe('waitForLog', () => {
  afterEach(() => vi.useRealTimers());

  it('lost hint only delays', async () => {
    const bus = pollBus();
    const { rows, read } = fakeLog();
    setTimeout(() => rows.push({ seq: 1 }), 50);
    const got = await waitForLog({ bus, log, after: 0, read, timeoutMs: 2000, pollIntervalMs: 100 });
    expect(got.map((e) => e.seq)).toEqual([1]);
  });

  it('hint wakes the waiter before the poll interval', async () => {
    const bus = memoryBus();
    const { rows, read } = fakeLog();
    setTimeout(() => {
      rows.push({ seq: 1 });
      void bus.notify(log, 1);
    }, 50);
    const t0 = Date.now();
    const got = await waitForLog({ bus, log, after: 0, read, timeoutMs: 10000, pollIntervalMs: 5000 });
    expect(got.map((e) => e.seq)).toEqual([1]);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('timeout returns empty', async () => {
    const { read } = fakeLog();
    const got = await waitForLog({ bus: memoryBus(), log, after: 0, read, timeoutMs: 80, pollIntervalMs: 20 });
    expect(got).toEqual([]);
  });

  it('abort signal ends the wait with empty', async () => {
    const { read } = fakeLog();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const got = await waitForLog({ bus: memoryBus(), log, after: 0, read, timeoutMs: 10000, pollIntervalMs: 5000, signal: ac.signal });
    expect(got).toEqual([]);
  });

  it('returns immediately when events already exist and leaves no subscription behind', async () => {
    const bus = memoryBus();
    let live = 0;
    const sub = bus.subscribe.bind(bus);
    bus.subscribe = (l, cb) => {
      live++;
      const off = sub(l, cb);
      return () => (live--, off());
    };
    const { rows, read } = fakeLog();
    rows.push({ seq: 3 });
    const t0 = Date.now();
    const got = await waitForLog({ bus, log, after: 0, read, timeoutMs: 1000, pollIntervalMs: 100 });
    expect(got).toEqual([{ seq: 3 }]);
    expect(Date.now() - t0).toBeLessThan(50);
    expect(live).toBe(0);
  });

  it('leaks no timers or subscriptions on any exit path', async () => {
    vi.useFakeTimers();
    const bus = memoryBus();
    const unsubs = vi.fn();
    const sub = bus.subscribe.bind(bus);
    bus.subscribe = (l, cb) => {
      const u = sub(l, cb);
      return () => (unsubs(), u());
    };
    const { rows, read } = fakeLog();

    // success via hint
    const p1 = waitForLog({ bus, log, after: 0, read, timeoutMs: 10000, pollIntervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(10);
    rows.push({ seq: 1 });
    await bus.notify(log, 1);
    expect((await p1).length).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // timeout
    const p2 = waitForLog({ bus, log, after: 1, read, timeoutMs: 100, pollIntervalMs: 30 });
    await vi.advanceTimersByTimeAsync(200);
    expect(await p2).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // abort
    const ac = new AbortController();
    const p3 = waitForLog({ bus, log, after: 1, read, timeoutMs: 10000, pollIntervalMs: 5000, signal: ac.signal });
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    expect(await p3).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // already aborted
    expect(await waitForLog({ bus, log, after: 1, read, timeoutMs: 1000, pollIntervalMs: 100, signal: ac.signal })).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubs).toHaveBeenCalledTimes(3);
  });
});
