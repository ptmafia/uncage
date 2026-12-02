import type { Bus, LogRef } from '@uncage/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

export type BusFactory = () => Promise<{ bus: Bus; cleanup?: () => Promise<void> }>;

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

/** Shared behaviour every wake-only `Bus` must satisfy. */
export function busContract(make: BusFactory): void {
  let bus: Bus;
  let cleanup: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    ({ bus, cleanup } = await make());
  });
  afterEach(async () => {
    await bus.close();
    await cleanup?.();
  });

  const s1: LogRef = { kind: 'session', id: 's1' };

  describe('bus contract', () => {
    it('delivers the seq to subscribers of the same LogRef', async () => {
      const got: number[] = [];
      bus.subscribe(s1, (n) => got.push(n));
      await bus.notify(s1, 7);
      await until(() => got.length === 1);
      expect(got).toEqual([7]);
    });

    it('does not deliver other logs (different id or kind)', async () => {
      const got: number[] = [];
      bus.subscribe(s1, (n) => got.push(n));
      await bus.notify({ kind: 'session', id: 's2' }, 1);
      await bus.notify({ kind: 'machine', id: 's1' }, 2);
      await bus.notify(s1, 3);
      await until(() => got.length >= 1);
      await settle();
      expect(got).toEqual([3]);
    });

    it('handles ids containing colons', async () => {
      const log: LogRef = { kind: 'machine', id: 'a:b:c' };
      const got: number[] = [];
      bus.subscribe(log, (n) => got.push(n));
      await bus.notify(log, 42);
      await until(() => got.length === 1);
      expect(got).toEqual([42]);
    });

    it('fans out to every subscriber', async () => {
      const a: number[] = [];
      const b: number[] = [];
      bus.subscribe(s1, (n) => a.push(n));
      bus.subscribe(s1, (n) => b.push(n));
      await bus.notify(s1, 1);
      await until(() => a.length === 1 && b.length === 1);
    });

    it('unsubscribe stops delivery', async () => {
      const got: number[] = [];
      const unsub = bus.subscribe(s1, (n) => got.push(n));
      await bus.notify(s1, 1);
      await until(() => got.length === 1);
      unsub();
      unsub();
      await bus.notify(s1, 2);
      await settle();
      expect(got).toEqual([1]);
    });
  });
}
