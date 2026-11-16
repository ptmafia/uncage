import type { HubStore, MachineRecord, RunRecord, SessionRecord } from '@uncage/hub';
import type { HubEvent } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

export type StoreFactory = () => Promise<{ store: HubStore; cleanup?: () => Promise<void> }>;

const T0 = Date.parse('2026-11-16T00:00:00.000Z');
const iso = (offsetMs = 0) => new Date(T0 + offsetMs).toISOString();

export const machineFixture = (over: Partial<MachineRecord> = {}): MachineRecord => ({
  id: 'm1',
  userId: 'u1',
  tokenHash: 'hash-m1',
  name: 'laptop',
  os: 'darwin',
  agentVersion: '1.0.0',
  protocol: [1, 0],
  createdAt: iso(),
  lastSeenAt: iso(),
  ...over,
});

export const sessionFixture = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: 's1',
  userId: 'u1',
  machineId: 'm1',
  runtime: 'claude',
  status: 'pending',
  settings: {},
  lastSeq: 0,
  createdAt: iso(),
  ...over,
});

export const runFixture = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1',
  sessionId: 's1',
  state: 'queued',
  createdAt: iso(),
  ...over,
});

const event = (sessionId: string, i = 0): Omit<HubEvent, 'seq'> => ({
  sessionId,
  type: 'message.delta',
  v: [1, 0],
  at: iso(i),
  payload: { text: `chunk ${i}`, n: i, nested: [1, { ok: true }] },
});

/**
 * Behaviour every `HubStore` must have. Call inside a test file; `make` returns a fresh, empty store
 * per test.
 */
export function hubStoreContract(make: StoreFactory): void {
  let store: HubStore;
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    ({ store, cleanup } = await make());
  });
  afterEach(async () => {
    await store.close();
    await cleanup?.();
  });

  /** Machine m1 with sessions s1 and s2 (and run r1 in s1). */
  const seed = () =>
    store.tx(async (t) => {
      await t.insertMachine(machineFixture());
      await t.insertSession(sessionFixture({ id: 's1' }));
      await t.insertSession(sessionFixture({ id: 's2', createdAt: iso(1000) }));
      await t.insertRun(runFixture());
    });

  describe('event log', () => {
    it('appendEvent assigns contiguous seq per session', async () => {
      await seed();
      const appended = await store.tx(async (t) => [
        await t.appendEvent(event('s1', 1)),
        await t.appendEvent(event('s1', 2)),
        await t.appendEvent({ ...event('s1', 3), runId: 'r1' }),
      ]);
      expect(appended.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(appended[2]).toEqual({ ...event('s1', 3), runId: 'r1', seq: 3 });
      const other = await store.tx((t) => t.appendEvent(event('s2')));
      expect(other.seq).toBe(1);
      const s1 = await store.tx((t) => t.getSession('s1'));
      expect(s1?.lastSeq).toBe(3);
      const read = await store.tx((t) => t.readEvents('s1', 0, 100));
      expect(read).toEqual(appended);
    });

    it('concurrent appendEvent never duplicates seq', async () => {
      await seed();
      await Promise.all(Array.from({ length: 20 }, (_, i) => store.tx((t) => t.appendEvent(event('s1', i)))));
      const read = await store.tx((t) => t.readEvents('s1', 0, 100));
      expect(read.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect((await store.tx((t) => t.getSession('s1')))?.lastSeq).toBe(20);
    });

    it('readEvents returns seq > after, ascending, at most limit', async () => {
      await seed();
      await store.tx(async (t) => {
        for (let i = 0; i < 10; i++) await t.appendEvent(event('s1', i));
        await t.appendEvent(event('s2'));
      });
      const page = await store.tx((t) => t.readEvents('s1', 3, 4));
      expect(page.map((e) => e.seq)).toEqual([4, 5, 6, 7]);
      expect(page.every((e) => e.sessionId === 's1')).toBe(true);
      expect((await store.tx((t) => t.readEvents('s1', 8, 100))).map((e) => e.seq)).toEqual([9, 10]);
      expect(await store.tx((t) => t.readEvents('s1', 10, 100))).toEqual([]);
      expect(await store.tx((t) => t.readEvents('nope', 0, 100))).toEqual([]);
    });

    it('appendEvent to an unknown session fails', async () => {
      await expect(store.tx((t) => t.appendEvent(event('nope')))).rejects.toThrow();
    });

    it('a failed tx writes nothing', async () => {
      await seed();
      await expect(
        store.tx(async (t) => {
          await t.appendEvent(event('s1'));
          await t.updateSession('s1', { title: 'changed' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await store.tx((t) => t.readEvents('s1', 0, 100))).toEqual([]);
      const s1 = await store.tx((t) => t.getSession('s1'));
      expect(s1?.lastSeq).toBe(0);
      expect(s1?.title).toBeUndefined();
      // The store is still usable afterwards.
      expect((await store.tx((t) => t.appendEvent(event('s1')))).seq).toBe(1);
    });
  });

  describe('runs', () => {
    it('transitionRun only moves from allowed states; terminal is final', async () => {
      await seed();
      await store.tx(async (t) => {
        expect(await t.getRun('r1')).toEqual(runFixture());
        expect(await t.transitionRun('r1', ['running'], 'completed')).toBe(false);
        expect(await t.transitionRun('r1', ['queued'], 'running')).toBe(true);
        expect((await t.getRun('r1'))?.state).toBe('running');
        expect((await t.getRun('r1'))?.endedAt).toBeUndefined();
        expect(await t.transitionRun('r1', ['running'], 'completed')).toBe(true);
        const done = await t.getRun('r1');
        expect(done?.state).toBe('completed');
        expect(typeof done?.endedAt).toBe('string');
        expect(await t.transitionRun('r1', ['completed'], 'running')).toBe(false);
        expect(await t.transitionRun('r1', ['queued', 'running', 'completed'], 'failed')).toBe(false);
        expect((await t.getRun('r1'))?.state).toBe('completed');
        expect(await t.transitionRun('missing', ['queued'], 'running')).toBe(false);
        expect(await t.getRun('missing')).toBeNull();
      });
    });
  });

  describe('machines', () => {
    it('machines: insert, get, find by token hash, list, update', async () => {
      const m1 = machineFixture();
      const m2 = machineFixture({ id: 'm2', tokenHash: 'hash-m2', name: 'desktop', createdAt: iso(1000) });
      const other = machineFixture({ id: 'm3', userId: 'u2', tokenHash: 'hash-m3' });
      await store.tx(async (t) => {
        await t.insertMachine(m2);
        await t.insertMachine(m1);
        await t.insertMachine(other);
      });
      await store.tx(async (t) => {
        expect(await t.getMachine('m1')).toEqual(m1);
        expect(await t.getMachine('zzz')).toBeNull();
        expect(await t.findMachineByTokenHash('hash-m2')).toEqual(m2);
        expect(await t.findMachineByTokenHash('nope')).toBeNull();
        expect(await t.listMachines('u1')).toEqual([m1, m2]);
        expect(await t.listMachines('u3')).toEqual([]);
        await t.updateMachine('m1', { name: 'renamed', os: 'linux', agentVersion: '1.1.0', protocol: [1, 2] });
      });
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual({
        ...m1,
        name: 'renamed',
        os: 'linux',
        agentVersion: '1.1.0',
        protocol: [1, 2],
      });
      await store.tx((t) => t.updateMachine('m1', { revokedAt: iso(5000) }));
      expect((await store.tx((t) => t.getMachine('m1')))?.revokedAt).toBe(iso(5000));
      await store.tx((t) => t.updateMachine('m1', {}));
      expect((await store.tx((t) => t.getMachine('m1')))?.name).toBe('renamed');
      await expect(store.tx((t) => t.insertMachine(machineFixture({ id: 'm9' })))).rejects.toThrow();
    });

    it('touchMachine skips writes inside minIntervalMs', async () => {
      await store.tx((t) => t.insertMachine(machineFixture()));
      const seen = async () => (await store.tx((t) => t.getMachine('m1')))?.lastSeenAt;
      await store.tx((t) => t.touchMachine('m1', iso(10_000), 30_000));
      expect(await seen()).toBe(iso());
      await store.tx((t) => t.touchMachine('m1', iso(30_000), 30_000));
      expect(await seen()).toBe(iso());
      await store.tx((t) => t.touchMachine('m1', iso(30_001), 30_000));
      expect(await seen()).toBe(iso(30_001));
      await store.tx((t) => t.touchMachine('m1', iso(40_000), 0));
      expect(await seen()).toBe(iso(40_000));
      // Never moves backwards.
      await store.tx((t) => t.touchMachine('m1', iso(1), 0));
      expect(await seen()).toBe(iso(40_000));
    });
  });

  describe('sessions', () => {
    it('sessions: insert, list oldest first, update', async () => {
      await store.tx((t) => t.insertMachine(machineFixture()));
      const a = sessionFixture({ id: 'sa', createdAt: iso(2000), title: 'second', settings: { model: 'x', n: [1, 2] } });
      const b = sessionFixture({ id: 'sb', createdAt: iso(1000) });
      const c = sessionFixture({ id: 'sc', userId: 'u2' });
      await store.tx(async (t) => {
        await t.insertSession(a);
        await t.insertSession(b);
        await t.insertSession(c);
      });
      await store.tx(async (t) => {
        expect(await t.getSession('sa')).toEqual(a);
        expect(await t.getSession('nope')).toBeNull();
        expect(await t.listSessions('u1')).toEqual([b, a]);
        expect(await t.listSessions('u2')).toEqual([c]);
        await t.updateSession('sb', { title: 'hello', status: 'ready', settings: { effort: 'high' } });
      });
      expect(await store.tx((t) => t.getSession('sb'))).toEqual({
        ...b,
        title: 'hello',
        status: 'ready',
        settings: { effort: 'high' },
      });
      await store.tx((t) => t.updateSession('sb', { status: 'failed' }));
      expect(await store.tx((t) => t.getSession('sb'))).toMatchObject({ title: 'hello', status: 'failed' });
    });
  });
}
