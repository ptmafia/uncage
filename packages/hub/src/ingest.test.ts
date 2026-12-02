import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HubHttpError } from './http/errors.js';
import { ingest, ingestReports, isTransientDbError } from './ingest.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore, HubTx, MachineRecord } from './store/types.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW_ISO = '2026-11-16T09:00:00.000Z';
const machine: MachineRecord = {
  id: 'm1', userId: 'u1', tokenHash: 'h1', name: 'mac', os: 'darwin', agentVersion: '1.0.0',
  protocol: [1, 0], createdAt: AT, lastSeenAt: AT,
};
const other: MachineRecord = { ...machine, id: 'm2', tokenHash: 'h2' };

const ev = (seq: number, type = 'message.delta', payload: unknown = { messageId: 'x', chunkIndex: seq, text: `t${seq}` }, extra: Record<string, unknown> = {}) => ({
  seq, at: AT, kind: 'event', sessionId: 's1', type, payload, ...extra,
});

let store: HubStore;

beforeEach(async () => {
  store = await pgliteHubStore({});
  await store.tx(async (t) => {
    await t.insertMachine(machine);
    await t.insertMachine(other);
    const s = { userId: 'u1', runtime: 'claude', status: 'pending' as const, settings: {}, lastSeq: 0, createdAt: AT };
    await t.insertSession({ ...s, id: 's1', machineId: 'm1' });
    await t.insertSession({ ...s, id: 's2', machineId: 'm2' });
    await t.insertRun({ id: 'r1', sessionId: 's1', state: 'queued', createdAt: AT, tools: [] });
    await t.insertRun({ id: 'r2', sessionId: 's2', state: 'queued', createdAt: AT, tools: [] });
  });
});
afterEach(() => store.close());

const run = (from: number, reports: unknown[]) => store.tx((t) => ingestReports(t, machine, from, reports));
const events = (sessionId = 's1') => store.tx((t) => t.readEvents(sessionId, 0, 1000));

describe('transient database errors', () => {
  const failing = (code: string): HubStore => ({
    ...store,
    tx: (fn) =>
      store.tx((t) => {
        let first = true;
        const wrapped: HubTx = Object.create(t) as HubTx;
        wrapped.appendEvent = (e) => {
          if (first) {
            first = false;
            throw Object.assign(new Error('boom'), { code });
          }
          return t.appendEvent(e);
        };
        return fn(wrapped);
      }),
  });

  it('a transient database error fails the whole batch', async () => {
    await expect(ingest(failing('40P01'), machine, 0, [ev(1), ev(2)])).rejects.toThrow('boom');
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(0);
    expect(await events()).toHaveLength(0);
  });

  it('a non-transient database error skips that report only', async () => {
    const r = await ingest(failing('23505'), machine, 0, [ev(1), ev(2)]);
    expect(r).toMatchObject({ cursor: 2, skipped: 1 });
    expect(await events()).toHaveLength(1);
  });

  it('classifies transient codes', () => {
    for (const c of ['40001', '08006', '57014', '55P03']) expect(isTransientDbError({ code: c })).toBe(true);
    for (const c of ['23505', '42P01']) expect(isTransientDbError({ code: c })).toBe(false);
    expect(isTransientDbError(new Error('x'))).toBe(false);
    expect(isTransientDbError(null)).toBe(false);
  });
});

describe('ingestReports', () => {
  it('ingest ignores already-accepted reports', async () => {
    expect((await run(0, [ev(1), ev(2), ev(3)])).cursor).toBe(3);
    const second = await run(0, [ev(1), ev(2), ev(3), ev(4)]);
    expect(second.cursor).toBe(4);
    expect(second.skipped).toBe(0);
    const got = await events();
    expect(got.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(got.map((e) => (e.payload as { text: string }).text)).toEqual(['t1', 't2', 't3', 't4']);
    // a fully duplicate batch changes nothing and publishes nothing
    expect(await run(2, [ev(3), ev(4)])).toEqual({ cursor: 4, skipped: 0, hints: [], toolCalls: [], attention: [] });
    expect(await events()).toHaveLength(4);
  });

  it('a gap is refused with the current cursor', async () => {
    await run(0, [ev(1), ev(2)]);
    for (const [from, reports] of [[5, [ev(6)]], [2, [ev(4)]], [0, [ev(3), ev(5)]], [5, []]] as const) {
      const err = await run(from, [...reports]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HubHttpError);
      expect((err as HubHttpError).status).toBe(409);
      expect((err as HubHttpError).body).toMatchObject({ code: 'invalid_request', details: { cursor: 2 } });
    }
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(2);
    expect(await events()).toHaveLength(2);
  });

  it('unknown event types are stored and delivered', async () => {
    const payload = { a: 1, nested: [{ b: null }] };
    await run(0, [ev(1, 'future.thing', payload, { runId: 'r1', extra: 'kept?' })]);
    expect(await events()).toEqual([
      { seq: 1, sessionId: 's1', runId: 'r1', type: 'future.thing', v: [1, 0], at: AT, payload },
    ]);
  });

  it('skips, counts and logs event types outside EVENT_TYPE_PATTERN (no SSE frame injection)', async () => {
    const warnings: unknown[] = [];
    const logger = { warn: (_msg: string, data?: unknown) => void warnings.push(data) };
    const r = await store.tx((t) =>
      ingestReports(t, machine, 0, [ev(1, 'x\nid: 999999', {}), ev(2, 'a b', {}), ev(3, 'x'.repeat(129), {}), ev(4, 'future.ok', {})], { logger }),
    );
    expect(r).toMatchObject({ cursor: 4, skipped: 3 });
    expect((await events()).map((e) => e.type)).toEqual(['future.ok']);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatchObject({ seq: 1, kind: 'event' });
  });

  it('returns hints for every touched session log with its newest seq', async () => {
    const r = await run(0, [ev(1), ev(2)]);
    expect(r.hints).toEqual([{ log: { kind: 'session', id: 's1' }, seq: 2 }]);
  });

  it('skips and counts unknown kinds, malformed known kinds and foreign or missing sessions', async () => {
    const r = await run(0, [
      ev(1),
      { seq: 2, at: AT, kind: 'futureKind', whatever: true },
      { seq: 3, at: AT, kind: 'event', sessionId: 's1' }, // malformed: no type
      ev(4, 'message.delta', undefined, { sessionId: 's2' }), // belongs to m2
      ev(5, 'message.delta', undefined, { sessionId: 'nope' }),
      ev(6, 'run.completed', { durationMs: 'slow' }, { runId: 'r1' }), // invalid payload for a known type
      { seq: 7, at: AT, kind: 'toolCall', toolCallId: 'tc9', sessionId: 's2', runId: 'r2', name: 'x', input: {} },
      { seq: 8, at: AT, kind: 'commandResult', commandId: 'missing', ok: true },
      ev(9),
    ]);
    expect(r).toMatchObject({ cursor: 9, skipped: 7 });
    expect((await events()).map((e) => e.seq)).toEqual([1, 2]);
    expect(await events('s2')).toEqual([]);
    expect(await store.tx((t) => t.getToolCall('m1', 'tc9'))).toBeNull();
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('queued');
  });

  it('run lifecycle events move the run; a terminal run stays terminal', async () => {
    await run(0, [
      ev(1, 'run.started', { run: { id: 'r1', sessionId: 's1' } }, { runId: 'r1' }),
    ]);
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('running');
    await run(1, [ev(2, 'run.completed', { runId: 'r1', durationMs: 5 }, { runId: 'r1' })]);
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('completed');
    // The hub is the authority on run state: a refused transition is not appended.
    const refused = await run(2, [ev(3, 'run.failed', { runId: 'r1', error: { code: 'internal', message: 'x' } }, { runId: 'r1' })]);
    expect(refused).toMatchObject({ cursor: 3, skipped: 1, hints: [], toolCalls: [] });
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('completed');
    expect((await events()).map((e) => e.type)).toEqual(['run.started', 'run.completed']);
  });

  it('a run event for another session\'s run or a missing run is skipped', async () => {
    const r = await run(0, [
      ev(1, 'run.cancelled', { runId: 'r2' }, { runId: 'r2' }),
      ev(2, 'run.cancelled', { runId: 'nope' }, { runId: 'nope' }),
      ev(3, 'run.incomplete', { reason: 'outbox_overflow', droppedReports: 1 }), // no run id anywhere
    ]);
    expect(r).toMatchObject({ cursor: 3, skipped: 3 });
    expect((await store.tx((t) => t.getRun('r2')))!.state).toBe('queued');
    expect(await events()).toEqual([]);
  });

  it('a run event without a top-level runId is stored with the run id from its payload', async () => {
    await run(0, [ev(1, 'run.cancelled', { runId: 'r1' })]);
    expect((await events())[0]).toMatchObject({ type: 'run.cancelled', runId: 'r1' });
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('cancelled');
  });

  it('run.incomplete moves the run named by the report runId', async () => {
    await run(0, [ev(1, 'run.incomplete', { reason: 'outbox_overflow', droppedReports: 3 }, { runId: 'r1' })]);
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('incomplete');
  });

  it('approval.requested stores the approval once', async () => {
    const approval = { id: 'a1', runId: 'r1', title: 'Run rm?', detail: { cmd: 'rm' } };
    await run(0, [
      ev(1, 'approval.requested', { approval }, { runId: 'r1' }),
      ev(2, 'approval.requested', { approval }, { runId: 'r1' }), // same id again: skipped, batch survives
    ]);
    expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toMatchObject({
      id: 'a1', sessionId: 's1', runId: 'r1', machineId: 'm1', title: 'Run rm?',
    });
    expect((await events()).map((e) => e.seq)).toEqual([1]);
  });

  it('approval.requested needs a run of the same session; ids are scoped by machine', async () => {
    await store.tx((t) =>
      t.insertApproval({ id: 'taken', sessionId: 's2', runId: 'r2', machineId: 'm2', title: 'theirs', createdAt: AT }),
    );
    const r = await run(0, [
      ev(1, 'approval.requested', { approval: { id: 'a1' } }, { runId: 'r2' }), // r2 is s2's run
      ev(2, 'approval.requested', { approval: { id: 'a2', runId: 'nope' } }),
      ev(3, 'approval.requested', { approval: { id: 'a3' } }), // no run id
      ev(4, 'approval.requested', { approval: { id: 'taken', title: 'mine' } }, { runId: 'r1' }), // same id as m2's: no clash
    ]);
    expect(r).toMatchObject({ cursor: 4, skipped: 3 });
    for (const id of ['a1', 'a2', 'a3']) expect(await store.tx((t) => t.getApproval('m1', id))).toBeNull();
    expect(await store.tx((t) => t.getApproval('m2', 'taken'))).toMatchObject({ sessionId: 's2', machineId: 'm2', title: 'theirs' });
    expect(await store.tx((t) => t.getApproval('m1', 'taken'))).toMatchObject({ sessionId: 's1', machineId: 'm1', title: 'mine' });
    expect((await events()).map((e) => e.type)).toEqual(['approval.requested']);
  });

  it('approval.requested takes one run id for the row and the envelope', async () => {
    await run(0, [ev(1, 'approval.requested', { approval: { id: 'a1', runId: 'r1' } })]);
    expect((await events())[0]).toMatchObject({ type: 'approval.requested', runId: 'r1' });
    expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toMatchObject({ runId: 'r1' });
    // an envelope run id of another session's run is skipped, never replaced by the payload's
    const r = await run(1, [ev(2, 'approval.requested', { approval: { id: 'a2', runId: 'r1' } }, { runId: 'r2' })]);
    expect(r.skipped).toBe(1);
    expect(await store.tx((t) => t.getApproval('m1', 'a2'))).toBeNull();
    expect(await events()).toHaveLength(1);
  });

  it('approval.requested whose envelope and payload run ids differ is skipped as malformed', async () => {
    await store.tx((t) => t.insertRun({ id: 'r3', sessionId: 's1', state: 'running', createdAt: AT, tools: [] }));
    const r = await run(0, [
      ev(1, 'approval.requested', { approval: { id: 'a1', runId: 'r3' } }, { runId: 'r1' }), // both runs are s1's
      ev(2, 'approval.requested', { approval: { id: 'a2', runId: 'r1' } }, { runId: 'r1' }), // same id twice: fine
    ]);
    expect(r.skipped).toBe(1);
    expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toBeNull();
    expect(await store.tx((t) => t.getApproval('m1', 'a2'))).toMatchObject({ runId: 'r1' });
    expect((await events()).map((e) => e.runId)).toEqual(['r1']);
  });

  it('toolCall inserts a pending tool call when the run was offered the tool', async () => {
    await store.tx((t) => t.insertRun({ id: 'r3', sessionId: 's1', state: 'running', createdAt: AT, tools: ['echo'] }));
    const tc = { seq: 1, at: AT, kind: 'toolCall', toolCallId: 'tc1', sessionId: 's1', runId: 'r3', name: 'echo', input: { q: 1 } };
    const r = await store.tx((t) => ingestReports(t, machine, 0, [tc, { ...tc, seq: 2 }], { tools: new Set(['echo']) }));
    expect(r).toMatchObject({ skipped: 0, hints: [], toolCalls: ['tc1'] });
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({
      id: 'tc1', sessionId: 's1', runId: 'r3', machineId: 'm1', name: 'echo', input: { q: 1 }, state: 'pending',
    });
  });

  it('toolCall for a tool the run was not offered is answered tool_not_offered in the same transaction', async () => {
    const tc = { seq: 1, at: AT, kind: 'toolCall', toolCallId: 'tc1', sessionId: 's1', runId: 'r1', name: 'echo', input: { q: 1 } };
    const r = await store.tx((t) => ingestReports(t, machine, 0, [tc], { tools: new Set(['echo']) }));
    const cmds = await store.tx((t) => t.readCommands('m1', 0, 10));
    expect(cmds).toEqual([{ seq: 1, id: 'tool:tc1', op: 'toolResult', at: expect.any(String), args: { toolCallId: 'tc1', ok: false, error: { code: 'tool_not_offered', message: expect.any(String) } } }]);
    expect(r).toMatchObject({ skipped: 0, toolCalls: [], hints: [{ log: { kind: 'machine', id: 'm1' }, seq: 1 }] });
    expect(await store.tx((t) => t.getToolCall('m1', 'tc1'))).toMatchObject({ state: 'done', outcome: { ok: false, error: { code: 'tool_not_offered' } } });
  });

  it('toolCall needs a run of the same session', async () => {
    const tc = (seq: number, toolCallId: string, runId: string) => ({ seq, at: AT, kind: 'toolCall', toolCallId, sessionId: 's1', runId, name: 'echo', input: {} });
    const r = await run(0, [tc(1, 'tcA', 'r2'), tc(2, 'tcB', 'nope')]);
    expect(r).toMatchObject({ cursor: 2, skipped: 2 });
    expect(await store.tx((t) => t.getToolCall('m1', 'tcA'))).toBeNull();
    expect(await store.tx((t) => t.getToolCall('m1', 'tcB'))).toBeNull();
  });

  it('commandResult for createSession marks the session ready or failed with a session.updated event', async () => {
    await store.tx(async (t) => {
      await t.insertSession({ id: 's3', userId: 'u1', machineId: 'm1', runtime: 'codex', title: 'T', status: 'pending', settings: {}, lastSeq: 0, createdAt: AT });
      await t.appendCommand('m1', { id: 'cs1', op: 'createSession', args: { sessionId: 's1', runtime: 'claude' }, at: AT });
      await t.appendCommand('m1', { id: 'cs3', op: 'createSession', args: { sessionId: 's3', runtime: 'codex' }, at: AT });
    });
    const r = await run(0, [
      { seq: 1, at: AT, kind: 'commandResult', commandId: 'cs1', ok: true },
      { seq: 2, at: AT, kind: 'commandResult', commandId: 'cs3', ok: false, error: { code: 'internal', message: 'no codex' } },
    ]);
    expect(r.skipped).toBe(0);
    expect((await store.tx((t) => t.getSession('s1')))!.status).toBe('ready');
    expect((await store.tx((t) => t.getSession('s3')))!.status).toBe('failed');
    const [e1] = await events('s1');
    expect(e1).toMatchObject({ type: 'session.updated', payload: { session: { id: 's1', status: 'ready' } } });
    const [e3] = await events('s3');
    expect(e3).toMatchObject({
      type: 'session.updated',
      payload: { session: { id: 's3', title: 'T', status: 'failed' }, error: { code: 'internal' } },
    });
    expect(r.hints).toEqual([
      { log: { kind: 'session', id: 's1' }, seq: 1 },
      { log: { kind: 'session', id: 's3' }, seq: 1 },
    ]);
  });
});

/** Wraps a store so the first `n` report-cursor CAS calls lose, as if a concurrent POST won them. */
function losingCas(inner: HubStore, n: number): HubStore {
  let left = n;
  return {
    shared: inner.shared,
    blobs: inner.blobs,
    close: () => inner.close(),
    tx: (fn) =>
      inner.tx((t) => {
        const wrapped: HubTx = Object.create(t) as HubTx;
        wrapped.advanceReportCursor = async (id, from, to) => {
          if (left > 0) {
            left--;
            return false;
          }
          return t.advanceReportCursor(id, from, to);
        };
        return fn(wrapped);
      }),
  };
}

describe('ingest (transaction + CAS retry)', () => {
  it('retries once when the cursor CAS loses, applying the batch exactly once', async () => {
    const r = await ingest(losingCas(store, 1), machine, 0, [ev(1), ev(2)]);
    expect(r.cursor).toBe(2);
    expect((await events()).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('answers with the stored cursor and applies nothing when the CAS loses twice', async () => {
    const r = await ingest(losingCas(store, 2), machine, 0, [ev(1), ev(2)]);
    expect(r).toEqual({ cursor: 0, skipped: 0, hints: [], toolCalls: [], attention: [] });
    expect(await events()).toEqual([]);
  });
});

describe('wedged runs (final review)', () => {
  it('a failed startRun commandResult fails the queued run with a hub-authored run.failed', async () => {
    await store.tx(async (t) => {
      await t.appendCommand('m1', { id: 'run:s1:k', op: 'startRun', args: { sessionId: 's1', runId: 'r1', prompt: 'x', permission: 'write', tools: [] }, at: AT });
      await t.appendCommand('m1', { id: 'run:s2:k', op: 'startRun', args: { sessionId: 's2', runId: 'r2', prompt: 'x', permission: 'write', tools: [] }, at: AT });
    });
    const r = await store.tx((t) =>
      ingestReports(t, machine, 0, [
        { seq: 1, at: AT, kind: 'commandResult', commandId: 'run:s1:k', ok: false, error: { code: 'internal', message: 'no runtime' } },
        { seq: 2, at: AT, kind: 'commandResult', commandId: 'run:s1:k', ok: false }, // already failed: nothing more
        { seq: 3, at: AT, kind: 'commandResult', commandId: 'run:s2:k', ok: false }, // not this machine's command
      ], { now: NOW_ISO }),
    );
    expect(r.skipped).toBe(1);
    expect(await store.tx((t) => t.getRun('r1'))).toMatchObject({ state: 'failed', endedAt: NOW_ISO });
    expect(await events()).toEqual([
      { seq: 1, sessionId: 's1', runId: 'r1', type: 'run.failed', v: [1, 0], at: NOW_ISO, payload: { runId: 'r1', error: { code: 'internal', message: 'no runtime' } } },
    ]);
    expect(r.hints).toEqual([{ log: { kind: 'session', id: 's1' }, seq: 1 }]);
    expect((await store.tx((t) => t.getRun('r2')))!.state).toBe('queued');
  });

  it('an ok startRun commandResult changes nothing (the agent reports run.started)', async () => {
    await store.tx((t) => t.appendCommand('m1', { id: 'run:s1:k', op: 'startRun', args: { sessionId: 's1', runId: 'r1' }, at: AT }));
    expect(await run(0, [{ seq: 1, at: AT, kind: 'commandResult', commandId: 'run:s1:k', ok: true }])).toMatchObject({ skipped: 0, hints: [] });
    expect((await store.tx((t) => t.getRun('r1')))!.state).toBe('queued');
  });
});

describe('ingest hardening (final review)', () => {
  it('NUL and lone surrogates never jam ingest: payload, sessionId, at, type', async () => {
    const warnings: unknown[] = [];
    const logger = { warn: (_m: string, d?: unknown) => void warnings.push(d) };
    const r = await store.tx((t) =>
      ingestReports(t, machine, 0, [
        ev(1, 'message.delta', { messageId: 'x', chunkIndex: 1, text: 'a\u0000b', ['k\u0000']: 1 }),
        ev(2, 'message.delta', { messageId: 'x', chunkIndex: 2, text: 'lone \ud800 high, \udc00 low, pair \ud83d\ude00' }),
        ev(3, 'message.delta', undefined, { sessionId: 's1\u0000' }),
        ev(4, 'message.delta', undefined, { sessionId: '\ud800' }),
        ev(5, 'future.x', { ok: 1 }, { at: 'x\u0000' }),
        ev(6, 'future.y', { ok: 1 }, { runId: 'r\u0000' }),
        ev(7),
      ], { logger, now: NOW_ISO }),
    );
    expect(r).toMatchObject({ cursor: 7, skipped: 2 });
    const got = await events();
    expect(got.map((e) => e.type)).toEqual(['message.delta', 'message.delta', 'future.x', 'future.y', 'message.delta']);
    expect(got[0]!.payload).toEqual({ messageId: 'x', chunkIndex: 1, text: 'a\ufffdb', ['k\ufffd']: 1 });
    expect((got[1]!.payload as { text: string }).text).toBe('lone \ufffd high, \ufffd low, pair \ud83d\ude00');
    expect(got[2]!.at).toBe(NOW_ISO);
    expect(got[3]!.runId).toBeUndefined();
  });

  it('a report whose write fails is skipped, counted and logged; the rest of the batch applies', async () => {
    const warnings: unknown[] = [];
    const logger = { warn: (_m: string, d?: unknown) => void warnings.push(d) };
    const failing: HubStore = {
      shared: false,
      blobs: store.blobs,
      close: () => store.close(),
      tx: (fn) =>
        store.tx((t) => {
          const wrapped = Object.create(t) as HubTx;
          wrapped.appendEvent = async (e) => {
            if ((e.payload as { text?: string } | undefined)?.text === 'boom') throw new Error('db said no');
            return t.appendEvent(e);
          };
          return fn(wrapped);
        }),
    };
    const r = await ingest(failing, machine, 0, [ev(1), ev(2, 'message.delta', { messageId: 'x', chunkIndex: 2, text: 'boom' }), ev(3)], { logger });
    expect(r).toMatchObject({ cursor: 3, skipped: 1 });
    expect((await events()).map((e) => (e.payload as { text: string }).text)).toEqual(['t1', 't3']);
    expect(warnings).toEqual([expect.objectContaining({ seq: 2, reason: expect.stringContaining('db said no') })]);
    expect(r.hints).toEqual([{ log: { kind: 'session', id: 's1' }, seq: 2 }]);
  });

  it('a report whose isolated apply rolls back fires no attention', async () => {
    const failing: HubStore = {
      shared: false,
      blobs: store.blobs,
      close: () => store.close(),
      tx: (fn) =>
        store.tx((t) => {
          const wrapped = Object.create(t) as HubTx;
          wrapped.appendEvent = async (e) => {
            if (e.type === 'approval.requested') throw new Error('db said no');
            return t.appendEvent(e);
          };
          return fn(wrapped);
        }),
    };
    const r = await ingest(
      failing,
      machine,
      0,
      [ev(1, 'approval.requested', { approval: { id: 'a9', runId: 'r1', title: 'x' } }, { runId: 'r1' })],
      { logger: { warn: () => {} } },
    );
    expect(r).toMatchObject({ skipped: 1, attention: [] });
  });

  it('agents may not author hub-only event types', async () => {
    const r = await run(0, [
      ev(1, 'session.created', { session: { id: 's1' } }),
      ev(2, 'session.updated', { session: { id: 's1', status: 'ready' } }),
      ev(3, 'approval.resolved', { approval: { id: 'a1' } }, { runId: 'r1' }),
      ev(4, 'run.queued', { run: { id: 'r1', state: 'queued' }, prompt: 'x', permission: 'write' }, { runId: 'r1' }),
      ev(5),
    ]);
    expect(r).toMatchObject({ cursor: 5, skipped: 4 });
    expect((await events()).map((e) => e.type)).toEqual(['message.delta']);
    expect((await store.tx((t) => t.getSession('s1')))!.status).toBe('pending');
  });

  it('a non-lifecycle event keeps its runId only when the run is in its session', async () => {
    await run(0, [
      ev(1, 'message.delta', undefined, { runId: 'r1' }),
      ev(2, 'message.delta', undefined, { runId: 'r2' }), // s2's run
      ev(3, 'message.delta', undefined, { runId: 'nope' }),
    ]);
    expect((await events()).map((e) => e.runId)).toEqual(['r1', undefined, undefined]);
  });

  it('event `at` is kept when ISO-8601, else replaced with the hub clock', async () => {
    const at = ['2026-11-16T01:02:03Z', '2026-11-16T01:02:03.123+09:00', 'yesterday', '2026-13-45T99:99:99Z', ''];
    await store.tx((t) => ingestReports(t, machine, 0, at.map((a, i) => ev(i + 1, 'future.x', {}, { at: a })), { now: NOW_ISO }));
    expect((await events()).map((e) => e.at)).toEqual([at[0], at[1], NOW_ISO, NOW_ISO, NOW_ISO]);
  });
});
