import type { ApprovalRecord, FileRecord, HubStore, HubTx, MachineRecord, RunRecord, SessionRecord, ToolCallRecord } from '@uncage/hub';
import { sha256Hex } from '@uncage/hub';
import type { HubEvent, RuntimeView } from '@uncage/protocol';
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
  tools: [],
  ...over,
});

export const approvalFixture = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: 'a1',
  sessionId: 's1',
  runId: 'r1',
  machineId: 'm1',
  title: 'Run rm -rf build/?',
  detail: { command: 'rm -rf build/', cwd: '/repo' },
  createdAt: iso(),
  ...over,
});

export const toolCallFixture = (over: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
  id: 'tc1',
  sessionId: 's1',
  runId: 'r1',
  machineId: 'm1',
  name: 'web_search',
  input: { q: 'uncage', n: [1, 2] },
  state: 'pending',
  createdAt: iso(),
  ...over,
});

export const fileFixture = (over: Partial<FileRecord> = {}): FileRecord => ({
  id: 'f1',
  sessionId: 's1',
  userId: 'u1',
  runId: null,
  machineId: null,
  name: 'notes.txt',
  mediaType: 'text/plain',
  bytes: 5,
  sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  state: 'pending',
  origin: 'upload',
  chunks: 1,
  idempotencyKey: null,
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
    // `make` may have failed, leaving these unset.
    await store?.close();
    await cleanup?.();
    cleanup = undefined;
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

    it('appendEvent without a payload reads back without one; null stays null', async () => {
      await seed();
      const { payload: _omit, ...bare } = event('s1', 1);
      void _omit;
      await store.tx(async (t) => {
        await t.appendEvent({ ...bare, payload: undefined });
        await t.appendEvent({ ...bare, payload: null });
      });
      const [a, b] = await store.tx((t) => t.readEvents('s1', 0, 100));
      expect(a?.payload).toBeUndefined();
      expect(a && 'payload' in a).toBe(false);
      expect(b?.payload).toBeNull();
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

  describe('savepoint', () => {
    it('undoes only the failed unit; the transaction goes on and commits', async () => {
      await seed();
      const out = await store.tx(async (t) => {
        await t.appendEvent(event('s1', 1));
        await expect(
          t.savepoint(async () => {
            await t.appendEvent(event('s1', 2));
            await t.updateSession('s1', { title: 'undone' });
            throw new Error('unit failed');
          }),
        ).rejects.toThrow('unit failed');
        // a failing statement inside a savepoint does not poison the transaction either
        await expect(t.savepoint(() => t.insertMachine(machineFixture()))).rejects.toThrow();
        expect(await t.savepoint(async () => (await t.appendEvent(event('s1', 3))).seq)).toBe(2);
        return t.readEvents('s1', 0, 100);
      });
      expect(out.map((e) => e.payload)).toEqual([event('s1', 1).payload, event('s1', 3).payload]);
      expect(await store.tx((t) => t.readEvents('s1', 0, 100))).toEqual(out);
      expect((await store.tx((t) => t.getSession('s1')))?.title).toBeUndefined();
    });
  });

  describe('text the database cannot store', () => {
    it('NUL and lone surrogates are stored as U+FFFD in text and JSON; reads by such ids do not fail', async () => {
      await seed();
      await store.tx(async (t) => {
        await t.appendEvent({ ...event('s1'), type: 'x\u0000y', at: '\ud800', payload: { ['k\u0000']: 'v\u0000\udfff', ok: '\ud83d\ude00' } });
        await t.insertApproval(approvalFixture({ id: 'a\u0000', title: 't\u0000', detail: { d: '\u0000' } }));
      });
      const [e] = await store.tx((t) => t.readEvents('s1', 0, 100));
      expect(e).toMatchObject({ type: 'x\ufffdy', at: '\ufffd', payload: { ['k\ufffd']: 'v\ufffd\ufffd', ok: '\ud83d\ude00' } });
      expect(await store.tx((t) => t.getSession('s\u0000'))).toBeNull();
      expect(await store.tx((t) => t.getApproval('m1', 'a\u0000'))).toMatchObject({ title: 't\ufffd', detail: { d: '\ufffd' } });
    });
  });

  describe('runs', () => {
    it('transitionRun only moves from allowed states; terminal is final', async () => {
      await seed();
      await store.tx(async (t) => {
        expect(await t.getRun('r1')).toEqual(runFixture());
        expect(await t.transitionRun('r1', ['running'], 'completed', iso())).toBe(false);
        expect(await t.transitionRun('r1', ['queued'], 'running', iso())).toBe(true);
        expect((await t.getRun('r1'))?.state).toBe('running');
        expect((await t.getRun('r1'))?.endedAt).toBeUndefined();
        expect(await t.transitionRun('r1', ['running'], 'completed', iso(5000))).toBe(true);
        const done = await t.getRun('r1');
        expect(done?.state).toBe('completed');
        // endedAt is the caller's clock (the hub's injected `now`), not the database's.
        expect(done?.endedAt).toBe(iso(5000));
        expect(await t.transitionRun('r1', ['completed'], 'running', iso())).toBe(false);
        expect(await t.transitionRun('r1', ['queued', 'running', 'completed'], 'failed', iso())).toBe(false);
        expect((await t.getRun('r1'))?.state).toBe('completed');
        expect(await t.transitionRun('missing', ['queued'], 'running', iso())).toBe(false);
        expect(await t.getRun('missing')).toBeNull();
      });
    });

    it('activeRun returns the session’s non-terminal run, or null', async () => {
      await seed();
      await store.tx(async (t) => {
        expect(await t.activeRun('s1')).toEqual(runFixture());
        expect(await t.activeRun('s2')).toBeNull();
        expect(await t.activeRun('missing')).toBeNull();
        await t.transitionRun('r1', ['queued'], 'running', iso());
        expect((await t.activeRun('s1'))?.state).toBe('running');
        await t.insertRun(runFixture({ id: 'r0', sessionId: 's2', state: 'cancelled', createdAt: iso(-1000) }));
        expect(await t.activeRun('s2')).toBeNull();
        for (const to of ['completed', 'failed', 'cancelled', 'incomplete'] as const) {
          await t.insertRun(runFixture({ id: `r-${to}`, state: 'queued' }));
          await t.transitionRun(`r-${to}`, ['queued'], to, iso());
        }
        await t.transitionRun('r1', ['running'], 'completed', iso());
        expect(await t.activeRun('s1')).toBeNull();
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

    it('lockMachine returns the machine row, or null when unknown', async () => {
      const m1 = machineFixture();
      await store.tx((t) => t.insertMachine(m1));
      expect(await store.tx((t) => t.lockMachine('m1'))).toEqual(m1);
      expect(await store.tx((t) => t.lockMachine('zzz'))).toBeNull();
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
    it('touchMachine writes the first contact of a machine never seen (lastSeenAt null)', async () => {
      await store.tx((t) => t.insertMachine(machineFixture({ lastSeenAt: null })));
      const seen = async () => (await store.tx((t) => t.getMachine('m1')))?.lastSeenAt;
      expect(await seen()).toBeNull();
      await store.tx((t) => t.touchMachine('m1', iso(1_000), 30_000));
      expect(await seen()).toBe(iso(1_000));
    });
    it('machines: pairing and grant columns round-trip; patch sets and clears them', async () => {
      const m1 = machineFixture({ connectIp: '203.0.113.9', connectedVia: 'ticket', grantState: 'none' });
      await store.tx((t) => t.insertMachine(m1));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual(m1);
      await store.tx((t) => t.updateMachine('m1', { grantState: 'accepted', grantVersion: 3, grantHash: 'sha256:abc' }));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual({ ...m1, grantState: 'accepted', grantVersion: 3, grantHash: 'sha256:abc' });
      await store.tx((t) => t.updateMachine('m1', { grantState: 'none', grantVersion: null, grantHash: null }));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual({ ...m1, grantState: 'none' });
      // A machine stored without them (pre-pairing rows) reads back without them.
      const bare = machineFixture({ id: 'm2', tokenHash: 'hash-m2' });
      await store.tx((t) => t.insertMachine(bare));
      expect(await store.tx((t) => t.getMachine('m2'))).toEqual(bare);
    });
  });

  describe('pairing codes and tickets', () => {
    const code = (over: Partial<Parameters<HubTx['insertPairCode']>[0]> = {}) => ({
      codeHash: 'code-1',
      userId: 'u1',
      challenge: 'ch',
      callback: 'http://127.0.0.1:4567/cb',
      expiresAt: iso(120_000),
      ...over,
    });

    it('takePairCode returns the record once, before it expires', async () => {
      await store.tx((t) => t.insertPairCode(code()));
      expect(await store.tx((t) => t.takePairCode('nope', iso(1)))).toBeNull();
      expect(await store.tx((t) => t.takePairCode('code-1', iso(1)))).toEqual(code());
      expect(await store.tx((t) => t.takePairCode('code-1', iso(2)))).toBeNull();
      await store.tx((t) => t.insertPairCode(code({ codeHash: 'code-2' })));
      expect(await store.tx((t) => t.takePairCode('code-2', iso(120_000)))).toBeNull();
      expect(await store.tx((t) => t.takePairCode('code-2', iso(200_000)))).toBeNull();
    });

    it('takeTicket: the issuing user once, then ticket_used; ticket_expired after expiresAt; null when unknown', async () => {
      await store.tx(async (t) => {
        await t.insertTicket({ ticketHash: 'tk-1', userId: 'u1', expiresAt: iso(600_000) });
        await t.insertTicket({ ticketHash: 'tk-2', userId: 'u2', expiresAt: iso(600_000) });
      });
      expect(await store.tx((t) => t.takeTicket('nope', iso(1)))).toBeNull();
      expect(await store.tx((t) => t.takeTicket('tk-1', iso(1)))).toEqual({ userId: 'u1' });
      expect(await store.tx((t) => t.takeTicket('tk-1', iso(2)))).toEqual({ error: 'ticket_used' });
      expect(await store.tx((t) => t.takeTicket('tk-2', iso(600_000)))).toEqual({ error: 'ticket_expired' });
      expect(await store.tx((t) => t.takeTicket('tk-2', iso(700_000)))).toEqual({ error: 'ticket_expired' });
    });

    it('takePairCode and takeTicket are atomic under concurrency', async () => {
      await store.tx(async (t) => {
        await t.insertPairCode(code());
        await t.insertTicket({ ticketHash: 'tk-1', userId: 'u1', expiresAt: iso(600_000) });
      });
      const codes = await Promise.all(Array.from({ length: 10 }, () => store.tx((t) => t.takePairCode('code-1', iso(1)))));
      expect(codes.filter((c) => c !== null)).toHaveLength(1);
      const tickets = await Promise.all(Array.from({ length: 10 }, () => store.tx((t) => t.takeTicket('tk-1', iso(1)))));
      expect(tickets.filter((r) => r !== null && 'userId' in r)).toHaveLength(1);
      expect(tickets.filter((r) => r !== null && 'error' in r && r.error === 'ticket_used')).toHaveLength(9);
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

  describe('commands', () => {
    const cmd = (id: string, i = 0) => ({ id, op: 'run.start', args: { prompt: `p${i}`, n: [i] }, at: iso(i) });

    it('appendCommand: per-machine seq; same id is idempotent', async () => {
      await store.tx(async (t) => {
        await t.insertMachine(machineFixture());
        await t.insertMachine(machineFixture({ id: 'm2', tokenHash: 'hash-m2' }));
      });
      const first = await store.tx(async (t) => [
        await t.appendCommand('m1', cmd('c1', 1)),
        await t.appendCommand('m1', cmd('c2', 2)),
        await t.appendCommand('m2', cmd('c1', 3)),
      ]);
      expect(first).toEqual([
        { seq: 1, ...cmd('c1', 1) },
        { seq: 2, ...cmd('c2', 2) },
        { seq: 1, ...cmd('c1', 3) },
      ]);
      // Re-append with the same id returns the stored command (original args), no new seq.
      const again = await store.tx((t) => t.appendCommand('m1', cmd('c1', 9)));
      expect(again).toEqual({ seq: 1, ...cmd('c1', 1) });
      expect((await store.tx((t) => t.appendCommand('m1', cmd('c3', 4)))).seq).toBe(3);
      expect(await store.tx((t) => t.readCommands('m1', 0, 100))).toEqual([
        { seq: 1, ...cmd('c1', 1) },
        { seq: 2, ...cmd('c2', 2) },
        { seq: 3, ...cmd('c3', 4) },
      ]);
      expect((await store.tx((t) => t.readCommands('m1', 1, 1))).map((c) => c.seq)).toEqual([2]);
      expect(await store.tx((t) => t.readCommands('m1', 3, 100))).toEqual([]);
      expect(await store.tx((t) => t.readCommands('m2', 0, 100))).toEqual([{ seq: 1, ...cmd('c1', 3) }]);
      await expect(store.tx((t) => t.appendCommand('nope', cmd('c1')))).rejects.toThrow();
    });

    it('getCommand finds a command by machine and id; lastCommandSeq tracks the log head', async () => {
      await store.tx(async (t) => {
        await t.insertMachine(machineFixture());
        await t.insertMachine(machineFixture({ id: 'm2', tokenHash: 'hash-m2' }));
      });
      expect(await store.tx((t) => t.lastCommandSeq('m1'))).toBe(0);
      await store.tx(async (t) => {
        await t.appendCommand('m1', cmd('c1', 1));
        await t.appendCommand('m1', cmd('c2', 2));
      });
      await store.tx(async (t) => {
        expect(await t.getCommand('m1', 'c2')).toEqual({ seq: 2, ...cmd('c2', 2) });
        expect(await t.getCommand('m2', 'c2')).toBeNull();
        expect(await t.getCommand('m1', 'nope')).toBeNull();
        expect(await t.lastCommandSeq('m1')).toBe(2);
        expect(await t.lastCommandSeq('m2')).toBe(0);
        expect(await t.lastCommandSeq('nope')).toBe(0);
      });
    });

    it('lastCommandOf finds the newest command of an op', async () => {
      await store.tx((t) => t.insertMachine(machineFixture()));
      expect(await store.tx((t) => t.lastCommandOf('m1', 'grantUpdate'))).toBeNull();
      await store.tx(async (t) => {
        await t.appendCommand('m1', { ...cmd('g1', 1), op: 'grantUpdate' });
        await t.appendCommand('m1', { ...cmd('g2', 2), op: 'grantUpdate' });
        await t.appendCommand('m1', cmd('c3', 3));
      });
      expect((await store.tx((t) => t.lastCommandOf('m1', 'grantUpdate')))?.id).toBe('g2');
      expect(await store.tx((t) => t.lastCommandOf('m2', 'grantUpdate'))).toBeNull();
    });

    it('concurrent appendCommand never duplicates seq and dedupes ids', async () => {
      await store.tx((t) => t.insertMachine(machineFixture()));
      const out = await Promise.all(
        Array.from({ length: 20 }, (_, i) => store.tx((t) => t.appendCommand('m1', cmd(`c${i % 10}`, i % 10)))),
      );
      const read = await store.tx((t) => t.readCommands('m1', 0, 100));
      expect(read.map((c) => c.seq)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
      expect(new Set(read.map((c) => c.id)).size).toBe(10);
      for (const c of out) expect(read).toContainEqual(c);
    });

    it('advanceReportCursor is compare-and-set', async () => {
      await store.tx((t) => t.insertMachine(machineFixture()));
      await store.tx(async (t) => {
        expect(await t.getReportCursor('m1')).toBe(0);
        expect(await t.advanceReportCursor('m1', 0, 5)).toBe(true);
        expect(await t.advanceReportCursor('m1', 0, 7)).toBe(false);
        expect(await t.getReportCursor('m1')).toBe(5);
        expect(await t.advanceReportCursor('m1', 5, 7)).toBe(true);
        expect(await t.getReportCursor('m1')).toBe(7);
        expect(await t.advanceReportCursor('nope', 0, 1)).toBe(false);
      });
      const raced = await Promise.all(
        Array.from({ length: 10 }, (_, i) => store.tx((t) => t.advanceReportCursor('m1', 7, 8 + i))),
      );
      expect(raced.filter(Boolean)).toHaveLength(1);
      expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(8 + raced.indexOf(true));
    });
  });

  describe('approvals', () => {
    it('approval ids are unique per machine, not globally', async () => {
      const mine = approvalFixture();
      const theirs = approvalFixture({ machineId: 'm2', sessionId: 's9', title: 'other machine' });
      expect(await store.tx((t) => t.insertApproval(mine))).toBe('inserted');
      expect(await store.tx((t) => t.insertApproval(theirs))).toBe('inserted');
      expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toEqual(mine);
      expect(await store.tx((t) => t.getApproval('m2', 'a1'))).toEqual(theirs);
      expect(await store.tx((t) => t.getApproval('m3', 'a1'))).toBeNull();
      expect(await store.tx((t) => t.findApprovalsById('a1'))).toEqual([mine, theirs]);
      expect(await store.tx((t) => t.findApprovalsById('nope'))).toEqual([]);
      expect(await store.tx((t) => t.decideApproval('m2', 'a1', 'deny', 'u', iso(1)))).toBe('won');
      expect((await store.tx((t) => t.getApproval('m1', 'a1')))?.decision).toBeUndefined();
      expect(await store.tx((t) => t.decideApproval('m1', 'a1', 'allow', 'u', iso(2)))).toBe('won');
      expect(await store.tx((t) => t.decideApproval('m3', 'a1', 'allow', 'u', iso(2)))).toBe('missing');
    });

    it('insertApproval / getApproval round-trip', async () => {
      const a = approvalFixture();
      const bare = approvalFixture({ id: 'a2' });
      delete bare.detail;
      await store.tx(async (t) => {
        expect(await t.insertApproval(a)).toBe('inserted');
        expect(await t.insertApproval(bare)).toBe('inserted');
      });
      await store.tx(async (t) => {
        expect(await t.getApproval('m1', 'a1')).toEqual(a);
        const b = await t.getApproval('m1', 'a2');
        expect(b).toEqual(bare);
        expect(b && 'detail' in b).toBe(false);
        expect(await t.getApproval('m1', 'nope')).toBeNull();
      });
      // Idempotent by id: a second insert (even with other fields) changes nothing.
      expect(await store.tx((t) => t.insertApproval({ ...a, sessionId: 's9', title: 'other' }))).toBe('exists');
      expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toEqual(a);
    });

    it('decideApproval: exactly one winner under 10 concurrent decisions', async () => {
      await store.tx((t) => t.insertApproval(approvalFixture()));
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.tx((t) => t.decideApproval('m1', 'a1', i % 2 ? 'deny' : 'allow', `user${i}`, iso(1000 + i))),
        ),
      );
      expect(results.filter((r) => r === 'won')).toHaveLength(1);
      expect(results.filter((r) => r === 'lost')).toHaveLength(9);
      const w = results.indexOf('won');
      expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toEqual({
        ...approvalFixture(),
        decision: w % 2 ? 'deny' : 'allow',
        decidedBy: `user${w}`,
        decidedAt: iso(1000 + w),
      });
      expect(await store.tx((t) => t.decideApproval('m1', 'a1', 'allow', 'late', iso(9000)))).toBe('lost');
      expect(await store.tx((t) => t.decideApproval('m1', 'nope', 'allow', 'u', iso()))).toBe('missing');
    });
  });

  describe('tool calls', () => {
    const lease = (ms: number) => iso(ms);

    it('tool-call ids are unique per machine, not globally', async () => {
      const mine = toolCallFixture();
      const theirs = toolCallFixture({ machineId: 'm2', name: 'other' });
      expect(await store.tx((t) => t.insertToolCall(mine))).toBe('inserted');
      expect(await store.tx((t) => t.insertToolCall(theirs))).toBe('inserted');
      expect(await store.tx((t) => t.getToolCall('m2', 'tc1'))).toEqual(theirs);
      expect(await store.tx((t) => t.claimToolCall('m2', 'tc1', 'node-a', iso(30_000), iso(0)))).toBe(true);
      expect(await store.tx((t) => t.completeToolCall('m2', 'tc1', { ok: true }, 'node-a'))).toBe(true);
      expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toEqual(mine);
      expect(await store.tx((t) => t.claimToolCall('m3', 'tc1', 'node-a', iso(30_000), iso(0)))).toBe(false);
      expect(await store.tx((t) => t.completeToolCall('m3', 'tc1', { ok: true }))).toBe(false);
    });

    it('insertToolCall is idempotent by id and round-trips', async () => {
      const tc = toolCallFixture();
      expect(await store.tx((t) => t.insertToolCall(tc))).toBe('inserted');
      expect(await store.tx((t) => t.insertToolCall({ ...tc, name: 'other' }))).toBe('exists');
      expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toEqual(tc);
      expect(await store.tx((t) => t.getToolCall('m1', 'nope'))).toBeNull();
    });

    it('tool call claim: one claimant until lease expires; completed is final', async () => {
      await store.tx((t) => t.insertToolCall(toolCallFixture()));
      await store.tx(async (t) => {
        expect(await t.claimToolCall('m1', 'tc1', 'node-a', lease(30_000), iso(0))).toBe(true);
        expect(await t.getToolCall('m1', 'tc1')).toEqual({
          ...toolCallFixture(),
          state: 'running',
          claimedBy: 'node-a',
          leaseUntil: lease(30_000),
        });
        // Held: nobody else can claim before the lease runs out.
        expect(await t.claimToolCall('m1', 'tc1', 'node-b', lease(40_000), iso(10_000))).toBe(false);
        expect(await t.claimToolCall('m1', 'tc1', 'node-b', lease(40_000), iso(29_999))).toBe(false);
        // Expired: another node takes it over.
        expect(await t.claimToolCall('m1', 'tc1', 'node-b', lease(60_000), iso(30_000))).toBe(true);
        expect((await t.getToolCall('m1', 'tc1'))?.claimedBy).toBe('node-b');
        expect(await t.claimToolCall('m1', 'missing', 'node-a', lease(1), iso())).toBe(false);
      });
      const outcome = { ok: true, result: { hits: ['a', 'b'] } };
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', outcome))).toBe(true);
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', { ok: false, error: { code: 'x', message: 'y' } }))).toBe(
        false,
      );
      const done = await store.tx((t) => t.getToolCall('m1', 'tc1'));
      expect(done).toMatchObject({ state: 'done', outcome });
      // Completed is final, even long after the lease.
      expect(await store.tx((t) => t.claimToolCall('m1', 'tc1', 'node-c', lease(999_999), iso(500_000)))).toBe(false);
      expect(await store.tx((t) => t.completeToolCall('m1', 'missing', outcome))).toBe(false);
    });

    it('runs record their offered tool names', async () => {
      await seed();
      await store.tx((t) => t.insertRun(runFixture({ id: 'r2', tools: ['web_search', 'lookup'] })));
      expect(await store.tx((t) => t.getRun('r2'))).toEqual(runFixture({ id: 'r2', tools: ['web_search', 'lookup'] }));
      expect((await store.tx((t) => t.getRun('r1')))?.tools).toEqual([]);
    });

    it('completeToolCall with `by` only completes for the current claimant', async () => {
      await store.tx((t) => t.insertToolCall(toolCallFixture()));
      const outcome = { ok: true, result: 1 };
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', outcome, 'node-a'))).toBe(false); // unclaimed
      await store.tx((t) => t.claimToolCall('m1', 'tc1', 'node-a', lease(30_000), iso(0)));
      await store.tx((t) => t.claimToolCall('m1', 'tc1', 'node-b', lease(90_000), iso(30_000)));
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', outcome, 'node-a'))).toBe(false);
      expect((await store.tx((t) => t.getToolCall('m1', 'tc1')))?.state).toBe('running');
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', outcome, 'node-b'))).toBe(true);
      expect(await store.tx((t) => t.completeToolCall('m1', 'tc1', outcome, 'node-b'))).toBe(false);
      expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', outcome });
    });

    it('listRunnableToolCalls: pending or lease-expired calls of one machine, oldest first, at most limit', async () => {
      await store.tx(async (t) => {
        await t.insertToolCall(toolCallFixture({ id: 'p2', createdAt: iso(2) }));
        await t.insertToolCall(toolCallFixture({ id: 'p1', createdAt: iso(1) }));
        await t.insertToolCall(toolCallFixture({ id: 'held', createdAt: iso(0) }));
        await t.claimToolCall('m1', 'held', 'node-a', lease(30_000), iso(0));
        await t.insertToolCall(toolCallFixture({ id: 'expired', createdAt: iso(3) }));
        await t.claimToolCall('m1', 'expired', 'node-a', lease(10_000), iso(0));
        await t.insertToolCall(toolCallFixture({ id: 'done', createdAt: iso(0) }));
        await t.completeToolCall('m1', 'done', { ok: true });
        await t.insertToolCall(toolCallFixture({ id: 'other', machineId: 'm2', createdAt: iso(0) }));
        for (let i = 0; i < 25; i++) {
          await t.insertToolCall(toolCallFixture({ id: `bulk${String(i).padStart(2, '0')}`, machineId: 'm3', createdAt: iso(100 + i) }));
        }
      });
      const ids = async (machineId: string, now: string, limit?: number) =>
        (await store.tx((t) => t.listRunnableToolCalls(machineId, now, limit))).map((c) => c.id);
      expect(await ids('m1', iso(20_000))).toEqual(['p1', 'p2', 'expired']);
      expect(await ids('m1', iso(30_000))).toEqual(['held', 'p1', 'p2', 'expired']);
      expect(await ids('m1', iso(5_000))).toEqual(['p1', 'p2']);
      expect(await ids('m1', iso(20_000), 2)).toEqual(['p1', 'p2']);
      expect(await ids('m3', iso(0))).toHaveLength(20);
      expect(await store.tx((t) => t.listRunnableToolCalls('m1', iso(20_000)))).toContainEqual(toolCallFixture({ id: 'p1', createdAt: iso(1) }));
    });

    it('tool call claim: one winner under 10 concurrent claims', async () => {
      await store.tx((t) => t.insertToolCall(toolCallFixture()));
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => store.tx((t) => t.claimToolCall('m1', 'tc1', `node-${i}`, lease(30_000), iso(0)))),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await store.tx((t) => t.getToolCall('m1', 'tc1')))?.claimedBy).toBe(`node-${results.indexOf(true)}`);
      const errorOutcome = { ok: false, error: { code: 'tool_failed', message: 'nope', details: { n: 1 } } };
      const completes = await Promise.all(
        Array.from({ length: 5 }, () => store.tx((t) => t.completeToolCall('m1', 'tc1', errorOutcome))),
      );
      expect(completes.filter(Boolean)).toHaveLength(1);
      expect((await store.tx((t) => t.getToolCall('m1', 'tc1')))?.outcome).toEqual(errorOutcome);
    });
  });

  describe('blobs and files', () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    const HELLO = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

    it('blob put is content-addressed and idempotent (same bytes, same sha, one row)', async () => {
      const a = await store.blobs.put(bytes('hello'));
      const b = await store.blobs.put(bytes('hello'));
      expect(a).toEqual({ sha256: HELLO, bytes: 5 });
      expect(b).toEqual(a);
      expect(await store.blobs.has(HELLO)).toBe(true);
      expect(Array.from((await store.blobs.get(HELLO))!)).toEqual(Array.from(bytes('hello')));
      const empty = await store.blobs.put(new Uint8Array(0));
      expect(empty.bytes).toBe(0);
      expect((await store.blobs.get(empty.sha256))?.byteLength).toBe(0);
      await store.blobs.delete(HELLO);
      expect(await store.blobs.has(HELLO)).toBe(false);
      await store.blobs.delete(HELLO);
    });
    it('blob holds binary bytes unchanged', async () => {
      const all = Uint8Array.from({ length: 256 }, (_, i) => i);
      const { sha256 } = await store.blobs.put(all);
      expect(Array.from((await store.blobs.get(sha256))!)).toEqual(Array.from(all));
    });
    it('tx.blobs works inside a transaction (no deadlock), commits and rolls back with it', async () => {
      await seed();
      await store.tx((t) => t.insertFile(fileFixture({ chunks: 1 })));
      const chunk = bytes('chunk');
      // Bytes and the chunk row in one tx: the shape of an agent chunk upload.
      const { sha256 } = await store.tx(async (t) => {
        const put = await t.blobs.put(chunk);
        await t.putFileChunk('f1', 0, put.sha256);
        expect(await t.blobs.has(put.sha256)).toBe(true);
        return put;
      });
      expect(await store.blobs.has(sha256)).toBe(true);
      const rolled = bytes('rolled back');
      await expect(
        store.tx(async (t) => {
          await t.blobs.put(rolled);
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      const rolledSha = await sha256Hex(rolled);
      expect(await store.blobs.has(rolledSha)).toBe(false);
    });
    it('blob get of unknown sha is null', async () => {
      expect(await store.blobs.get('0'.repeat(64))).toBeNull();
      expect(await store.blobs.has('0'.repeat(64))).toBe(false);
    });
    it('files round-trip; idempotency key is per session; run files list oldest first', async () => {
      await seed();
      const f = fileFixture({ runId: 'r1', machineId: 'm1', origin: 'agent', idempotencyKey: 'k1' });
      expect(await store.tx((t) => t.insertFile(f))).toBe('inserted');
      expect(await store.tx((t) => t.insertFile(f))).toBe('exists');
      expect(await store.tx((t) => t.getFile('f1'))).toEqual(f);
      expect(await store.tx((t) => t.getFile('nope'))).toBeNull();
      expect(await store.tx((t) => t.findFileByIdempotencyKey('s1', 'k1'))).toEqual(f);
      expect(await store.tx((t) => t.findFileByIdempotencyKey('s2', 'k1'))).toBeNull();
      await store.tx((t) => t.insertFile(fileFixture({ id: 'f2', createdAt: iso(5) })));
      await store.tx((t) => t.insertFile(fileFixture({ id: 'f0', runId: 'r1', createdAt: iso(-5), idempotencyKey: 'k0' })));
      expect((await store.tx((t) => t.listRunFiles('r1'))).map((x) => x.id)).toEqual(['f0', 'f1']);
    });
    it('file chunks upsert idempotently and list in index order', async () => {
      await seed();
      await store.tx((t) => t.insertFile(fileFixture({ chunks: 3 })));
      await store.tx(async (t) => {
        await t.putFileChunk('f1', 2, 'c'.repeat(64));
        await t.putFileChunk('f1', 0, 'a'.repeat(64));
      });
      await store.tx(async (t) => {
        await t.putFileChunk('f1', 0, 'a'.repeat(64));
        await t.putFileChunk('f1', 1, 'b'.repeat(64));
      });
      expect(await store.tx((t) => t.fileChunks('f1'))).toEqual([
        { index: 0, sha256: 'a'.repeat(64) },
        { index: 1, sha256: 'b'.repeat(64) },
        { index: 2, sha256: 'c'.repeat(64) },
      ]);
      expect(await store.tx((t) => t.fileChunks('other'))).toEqual([]);
    });
    it('run attachments: a file attached to a run is attached on that run’s machine only; attaching twice is a no-op', async () => {
      await seed();
      await store.tx(async (t) => {
        await t.insertMachine(machineFixture({ id: 'm2', tokenHash: 'h2' }));
        await t.insertFile(fileFixture());
        await t.insertFile(fileFixture({ id: 'f2' }));
      });
      expect(await store.tx((t) => t.fileAttachedOnMachine('f1', 'm1'))).toBe(false);
      await store.tx((t) => t.attachRunFiles('r1', ['f1']));
      await store.tx((t) => t.attachRunFiles('r1', ['f1']));
      expect(await store.tx((t) => t.fileAttachedOnMachine('f1', 'm1'))).toBe(true);
      expect(await store.tx((t) => t.fileAttachedOnMachine('f1', 'm2'))).toBe(false);
      expect(await store.tx((t) => t.fileAttachedOnMachine('f2', 'm1'))).toBe(false);
      await store.tx((t) => t.attachRunFiles('r1', []));
    });
    it('blob references count files and chunks; deleting chunks returns their hashes', async () => {
      await seed();
      const a = 'a'.repeat(64);
      const b = 'b'.repeat(64);
      await store.tx(async (t) => {
        await t.insertFile(fileFixture({ chunks: 2, sha256: 'f'.repeat(64) }));
        await t.putFileChunk('f1', 0, a);
        await t.putFileChunk('f1', 1, b);
      });
      expect(await store.tx((t) => t.blobReferenced(a))).toBe(true);
      expect(await store.tx((t) => t.blobReferenced('f'.repeat(64)))).toBe(true);
      expect(await store.tx((t) => t.blobReferenced('c'.repeat(64)))).toBe(false);
      expect((await store.tx((t) => t.deleteFileChunks('f1'))).sort()).toEqual([a, b]);
      expect(await store.tx((t) => t.fileChunks('f1'))).toEqual([]);
      expect(await store.tx((t) => t.blobReferenced(a))).toBe(false);
      expect(await store.tx((t) => t.deleteFileChunks('f1'))).toEqual([]);
    });
    it('dropBlobIfUnreferenced deletes only a blob nothing names', async () => {
      await seed();
      const kept = await store.blobs.put(bytes('kept'));
      const loose = await store.blobs.put(bytes('loose'));
      await store.tx((t) => t.insertFile(fileFixture({ sha256: kept.sha256 })));
      expect(await store.tx((t) => t.dropBlobIfUnreferenced(kept.sha256))).toBe(false);
      expect(await store.blobs.has(kept.sha256)).toBe(true);
      expect(await store.tx((t) => t.dropBlobIfUnreferenced(loose.sha256))).toBe(true);
      expect(await store.blobs.has(loose.sha256)).toBe(false);
      // Already gone: nothing to do.
      expect(await store.tx((t) => t.dropBlobIfUnreferenced(loose.sha256))).toBe(false);
    });
    it('a blob put in an open transaction is never dropped as unreferenced before that transaction commits', async () => {
      // Two requests share bytes by hash: B re-puts existing bytes (a no-op for the content) and then
      // records a file naming them; A, meanwhile, drops the blob's last other reference. A must wait for
      // B and then see B's row: the bytes must survive.
      await seed();
      const data = bytes('the same bytes in two uploads');
      const { sha256 } = await store.blobs.put(data);
      let putDone!: () => void;
      const putSeen = new Promise<void>((r) => (putDone = r));
      const b = store.tx(async (t) => {
        await t.blobs.put(data);
        putDone();
        await new Promise((r) => setTimeout(r, 300));
        await t.insertFile(fileFixture({ sha256, bytes: data.byteLength }));
      });
      await putSeen;
      const a = store.tx((t) => t.dropBlobIfUnreferenced(sha256));
      await b;
      expect(await a).toBe(false);
      expect(await store.blobs.has(sha256)).toBe(true);
    });
    it('a put that races a delete of the same blob waits for it and stores the bytes again', async () => {
      await seed();
      const data = bytes('deleted then uploaded again');
      const { sha256 } = await store.blobs.put(data);
      let dropped!: () => void;
      const dropSeen = new Promise<void>((r) => (dropped = r));
      const a = store.tx(async (t) => {
        const gone = await t.dropBlobIfUnreferenced(sha256);
        dropped();
        await new Promise((r) => setTimeout(r, 300));
        return gone;
      });
      await dropSeen;
      const b = store.tx(async (t) => {
        await t.blobs.put(data);
        await t.insertFile(fileFixture({ sha256, bytes: data.byteLength }));
      });
      expect(await a).toBe(true);
      await b;
      expect(Array.from((await store.blobs.get(sha256))!)).toEqual(Array.from(data));
    });
    it('file state pending to ready is irreversible', async () => {
      await seed();
      await store.tx((t) => t.insertFile(fileFixture()));
      expect(await store.tx((t) => t.markFileReady('f1'))).toBe(true);
      expect((await store.tx((t) => t.getFile('f1')))?.state).toBe('ready');
      expect(await store.tx((t) => t.markFileReady('f1'))).toBe(false);
      expect((await store.tx((t) => t.getFile('f1')))?.state).toBe('ready');
      expect(await store.tx((t) => t.markFileReady('nope'))).toBe(false);
    });
    it('a sweep locking a file sees the state committed by a concurrent completion', async () => {
      await seed();
      await store.tx((t) => t.insertFile(fileFixture()));
      let ready!: () => void;
      const updated = new Promise<void>((resolve) => { ready = resolve; });
      const complete = store.tx(async (t) => {
        await t.markFileReady('f1');
        ready();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      await updated;
      const file = await store.tx((t) => t.getFile('f1', { forUpdate: true }));
      await complete;
      expect(file?.state).toBe('ready');
    });
    it('machine runtimes round-trip as JSON; null clears them', async () => {
      const runtimes: RuntimeView[] = [
        { id: 'claude', available: true, version: '2.1', outerSandbox: 'seatbelt', capabilities: { models: [{ id: 'a', label: 'A' }], nested: { ok: [1, 2] } } as unknown as RuntimeView['capabilities'] },
        { id: 'codex', available: false, reason: 'not installed', hint: 'npm i -g codex' },
      ];
      const m = machineFixture();
      await store.tx((t) => t.insertMachine(m));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual(m);
      await store.tx((t) => t.updateMachine('m1', { runtimes, runtimesReportedAt: iso(9) }));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual({ ...m, runtimes, runtimesReportedAt: iso(9) });
      expect((await store.tx((t) => t.listMachines('u1')))[0]?.runtimes).toEqual(runtimes);
      await store.tx((t) => t.updateMachine('m1', { runtimes: null, runtimesReportedAt: null }));
      expect(await store.tx((t) => t.getMachine('m1'))).toEqual(m);
      const m2 = machineFixture({ id: 'm2', tokenHash: 'h2', runtimes, runtimesReportedAt: iso(3) });
      await store.tx((t) => t.insertMachine(m2));
      expect(await store.tx((t) => t.getMachine('m2'))).toEqual(m2);
    });
    it('stale pending files: only pending ones created before the cutoff, oldest first, at most limit; deleteFile drops the row and its attachments', async () => {
      await seed();
      await store.tx(async (t) => {
        await t.insertFile(fileFixture({ id: 'old2', createdAt: iso(20) }));
        await t.insertFile(fileFixture({ id: 'old1', createdAt: iso(10) }));
        await t.insertFile(fileFixture({ id: 'ready', createdAt: iso(5), state: 'ready' }));
        await t.insertFile(fileFixture({ id: 'new', createdAt: iso(5000) }));
        await t.attachRunFiles('r1', ['old1']);
      });
      expect((await store.tx((t) => t.listStalePendingFiles(iso(1000), 10))).map((f) => f.id)).toEqual(['old1', 'old2']);
      expect((await store.tx((t) => t.listStalePendingFiles(iso(1000), 1))).map((f) => f.id)).toEqual(['old1']);
      expect(await store.tx((t) => t.deleteFile('old1'))).toBe(true);
      expect(await store.tx((t) => t.deleteFile('old1'))).toBe(false);
      expect(await store.tx((t) => t.getFile('old1'))).toBeNull();
      expect(await store.tx((t) => t.fileAttachedOnMachine('old1', 'm1'))).toBe(false);
      expect((await store.tx((t) => t.listStalePendingFiles(iso(1000), 10))).map((f) => f.id)).toEqual(['old2']);
    });
    it('blob orphans: recorded, refreshed by a later record, listed when due, locked only while still due', async () => {
      const a = 'a'.repeat(64);
      const b = 'b'.repeat(64);
      await store.tx((t) => t.markBlobOrphans([b, a, a], iso(0)));
      await store.tx((t) => t.markBlobOrphans([b], iso(10)));
      expect(await store.tx((t) => t.dueBlobOrphans(iso(5), 10))).toEqual([a]);
      expect(await store.tx((t) => t.dueBlobOrphans(iso(50), 10))).toEqual([a, b]);
      expect(await store.tx((t) => t.dueBlobOrphans(iso(50), 1))).toEqual([a]);
      expect(await store.tx((t) => t.lockBlobOrphan(b, iso(5)))).toBe(false);
      expect(await store.tx((t) => t.lockBlobOrphan(a, iso(5)))).toBe(true);
      await store.tx((t) => t.deleteBlobOrphan(a));
      expect(await store.tx((t) => t.lockBlobOrphan(a, iso(5)))).toBe(false);
      expect(await store.tx((t) => t.dueBlobOrphans(iso(50), 10))).toEqual([b]);
      await store.tx((t) => t.markBlobOrphans([], iso(0)));
    });
    it('a blob orphan record waits for a sweep holding the row, then records the hash again', async () => {
      const a = 'a'.repeat(64);
      await store.tx((t) => t.markBlobOrphans([a], iso(0)));
      let locked!: () => void;
      const lockSeen = new Promise<void>((r) => (locked = r));
      const sweep = store.tx(async (t) => {
        expect(await t.lockBlobOrphan(a, iso(5))).toBe(true);
        locked();
        await new Promise((r) => setTimeout(r, 300));
        await t.deleteBlobOrphan(a);
      });
      await lockSeen;
      // An upload of the same bytes records the hash before it writes them: it must land after the sweep.
      await store.tx((t) => t.markBlobOrphans([a], iso(100)));
      await sweep;
      expect(await store.tx((t) => t.dueBlobOrphans(iso(50), 10))).toEqual([]);
      expect(await store.tx((t) => t.dueBlobOrphans(iso(200), 10))).toEqual([a]);
    });
    it('push tickets: due ones are taken once per retry window, oldest first; delete ends them; a re-put keeps the first', async () => {
      const tk = (id: string, sentAt = iso(0)) => ({ id, token: `ExponentPushToken[${id}]`, sentAt });
      await store.tx((t) => t.putPushTickets([tk('t2'), tk('t1')], iso(100)));
      await store.tx((t) => t.putPushTickets([tk('t3')], iso(200)));
      await store.tx((t) => t.putPushTickets([tk('t1', iso(9))], iso(999)));
      expect(await store.tx((t) => t.takeDuePushTickets(iso(50), 10))).toEqual([]);
      const first = await store.tx((t) => t.takeDuePushTickets(iso(150), 10, iso(1000)));
      expect(first.map((x) => x.id).sort()).toEqual(['t1', 't2']);
      expect(first.find((x) => x.id === 't1')).toEqual(tk('t1'));
      // Taken: not again before the retry time; t3 is due now.
      expect((await store.tx((t) => t.takeDuePushTickets(iso(500), 10, iso(1000)))).map((x) => x.id)).toEqual(['t3']);
      await store.tx((t) => t.deletePushTickets(['t2', 't3']));
      await store.tx((t) => t.deletePushTickets([]));
      expect((await store.tx((t) => t.takeDuePushTickets(iso(1000), 10))).map((x) => x.id)).toEqual(['t1']);
      // Default retry: 5 minutes after `now`.
      expect(await store.tx((t) => t.takeDuePushTickets(iso(1000 + 299_000), 10))).toEqual([]);
      expect((await store.tx((t) => t.takeDuePushTickets(iso(1000 + 300_000), 1))).map((x) => x.id)).toEqual(['t1']);
    });
    it('concurrent push ticket takes never hand the same ticket to two takers', async () => {
      await store.tx((t) => t.putPushTickets(Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, token: 'x', sentAt: iso(0) })), iso(0)));
      const takes = await Promise.all(Array.from({ length: 5 }, () => store.tx((t) => t.takeDuePushTickets(iso(10), 8))));
      const ids = takes.flat().map((x) => x.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(30);
    });
    it('purge uses text comparison: expired codes and tickets go, live ones stay; offsets normalise to Z', async () => {
      const code = (codeHash: string, expiresAt: string) => ({ codeHash, userId: 'u1', challenge: 'c', callback: 'http://127.0.0.1:1/cb', expiresAt });
      // 2026-11-16T00:00Z + 120 s, written with a +09:00 offset: stored as Z.
      await store.tx((t) => t.insertPairCode(code('old', '2026-11-16T09:02:00.000+09:00')));
      await store.tx((t) => t.insertPairCode(code('recent', iso(1000 * 60 * 60 * 20))));
      // Inserting a code expiring > 1 day after `old` purges it; `recent` (within a day) stays.
      await store.tx((t) => t.insertPairCode(code('new', iso(1000 * 60 * 60 * 26))));
      expect(await store.tx((t) => t.takePairCode('old', iso(1)))).toBeNull();
      expect((await store.tx((t) => t.takePairCode('recent', iso(1))))?.expiresAt).toBe(iso(1000 * 60 * 60 * 20));
      expect((await store.tx((t) => t.takePairCode('new', iso(1))))?.codeHash).toBe('new');
      const old = await store.tx(async (t) => {
        await t.insertPairCode(code('norm', '2026-11-16T09:02:00.000+09:00'));
        return t.takePairCode('norm', iso(1));
      });
      expect(old?.expiresAt).toBe('2026-11-16T00:02:00.000Z');
      await store.tx((t) => t.insertTicket({ ticketHash: 't-old', userId: 'u1', expiresAt: '2026-11-16T09:02:00.000+09:00' }));
      await store.tx((t) => t.insertTicket({ ticketHash: 't-new', userId: 'u1', expiresAt: iso(1000 * 60 * 60 * 26) }));
      expect(await store.tx((t) => t.takeTicket('t-old', iso(1)))).toBeNull();
      expect(await store.tx((t) => t.takeTicket('t-new', iso(1)))).toEqual({ userId: 'u1' });
    });
  });
}
