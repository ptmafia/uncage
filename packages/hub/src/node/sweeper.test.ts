import { afterEach, describe, expect, it, vi } from 'vitest';
import { toNodeHandler } from './node-handler.js';
import { SWEEP_INTERVAL_MS, startSweeping } from './sweeper.js';

const fakeHub = (sweep: () => Promise<{ pendingFiles: number; orphanBlobs: number }>) => {
  const ac = new AbortController();
  return { hub: { basePath: '/uncage', handle: async () => null, sweep, closing: ac.signal }, close: () => ac.abort() };
};
const zero = async () => ({ pendingFiles: 0, orphanBlobs: 0 });

describe('hourly sweep (Node)', () => {
  afterEach(() => vi.useRealTimers());

  it('toNodeHandler sweeps every hour on an unref’d timer and stops when the hub closes', async () => {
    vi.useFakeTimers();
    const sweep = vi.fn(zero);
    const { hub, close } = fakeHub(sweep);
    toNodeHandler(hub);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS - 1);
    expect(sweep).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
    close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('sweepIntervalMs: false starts no timer; a custom interval is used', async () => {
    vi.useFakeTimers();
    const sweep = vi.fn(zero);
    toNodeHandler(fakeHub(sweep).hub, { sweepIntervalMs: false });
    expect(vi.getTimerCount()).toBe(0);
    toNodeHandler(fakeHub(sweep).hub, { sweepIntervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('a failing sweep is logged and the timer goes on; sweeps never overlap', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    let release!: () => void;
    const sweep = vi
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockImplementationOnce(() => new Promise((r) => (release = () => r({ pendingFiles: 0, orphanBlobs: 0 }))))
      .mockImplementation(zero);
    const { hub } = fakeHub(sweep);
    const stop = startSweeping(hub, { intervalMs: 100, logger: { warn } });
    await vi.advanceTimersByTimeAsync(100);
    expect(warn).toHaveBeenCalledWith('uncage hub: sweep failed', { error: 'Error: db down' });
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(300);
    expect(sweep).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(sweep).toHaveBeenCalledTimes(3);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the timer does not keep the process alive', () => {
    const { hub, close } = fakeHub(zero);
    const spy = vi.spyOn(globalThis, 'setInterval');
    startSweeping(hub);
    const timer = spy.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    close();
    spy.mockRestore();
  });
});
