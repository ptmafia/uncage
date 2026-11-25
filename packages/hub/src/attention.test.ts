import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Attention } from './attention.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const machine = {
  id: 'm1', userId: 'u1', name: 'mac', os: 'darwin', agentVersion: '1.0.0',
  protocol: [1, 0] as [number, number], createdAt: AT, lastSeenAt: AT,
};
let store: HubStore;
let hub: Hub;
let seq = 0;

async function setup(extra: Partial<HubOptions>): Promise<void> {
  hub = createHub({ publicUrl: 'https://site.test', getUser: async () => null, store, ...extra });
}
async function report(...reports: Record<string, unknown>[]): Promise<void> {
  const from = seq;
  const body = { from, reports: reports.map((r) => ({ seq: ++seq, at: AT, kind: 'event', sessionId: 's1', ...r })) };
  const res = await hub.handle(
    new Request('https://site.test/uncage/agent/reports', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  expect(res?.status).toBe(200);
  await hub.idle();
}
const approval = { type: 'approval.requested', runId: 'r1', payload: { approval: { id: 'a1', runId: 'r1', title: 'Run rm -rf', detail: 'secret detail' } } };

beforeEach(async () => {
  seq = 0;
  store = await pgliteHubStore({});
  await insertMachineWithToken(store, 'tok', machine);
  await store.tx(async (t) => {
    await t.insertSession({ id: 's1', machineId: 'm1', userId: 'u1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
    await t.insertRun({ id: 'r1', sessionId: 's1', state: 'running', createdAt: AT, tools: [] });
  });
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

describe('onAttention', () => {
  it('approval request fires one content-free attention after commit', async () => {
    const seen: Attention[] = [];
    let committed = false;
    await setup({
      onAttention: async (a) => {
        committed = (await store.tx((t) => t.getApproval('m1', 'a1'))) !== null;
        seen.push(a);
      },
    });
    await report(approval);
    expect(committed).toBe(true);
    expect(seen).toEqual([{ kind: 'approval', userId: 'u1', sessionId: 's1', runId: 'r1', approvalId: 'a1', deepLink: '/sessions/s1' }]);
    expect(JSON.stringify(seen)).not.toContain('secret');
    // a replayed approval does not fire again
    await report(approval);
    expect(seen).toHaveLength(1);
  });

  it('fires once per terminal run: failed and completed', async () => {
    const seen: Attention[] = [];
    await setup({ onAttention: (a) => void seen.push(a) });
    await report({ type: 'run.failed', runId: 'r1', payload: { runId: 'r1', error: { code: 'internal', message: 'boom' } } });
    await report({ type: 'run.completed', runId: 'r1', payload: { runId: 'r1', durationMs: 1 } }); // already terminal: refused
    expect(seen).toEqual([{ kind: 'run.failed', userId: 'u1', sessionId: 's1', runId: 'r1', deepLink: '/sessions/s1' }]);
    await store.tx((t) => t.insertRun({ id: 'r2', sessionId: 's1', state: 'running', createdAt: AT, tools: [] }));
    await report({ type: 'run.completed', runId: 'r2', payload: { runId: 'r2', durationMs: 5 } });
    expect(seen[1]).toMatchObject({ kind: 'run.completed', runId: 'r2' });
  });

  it('content only with attentionContent', async () => {
    const seen: Attention[] = [];
    await setup({ onAttention: (a) => void seen.push(a), attentionContent: true });
    await report(approval);
    expect(seen[0]?.content).toEqual({ title: 'Run rm -rf', text: 'secret detail' });
  });

  it('a throwing onAttention does not fail ingest', async () => {
    const warnings: string[] = [];
    await setup({
      onAttention: () => {
        throw new Error('push down');
      },
      logger: { warn: (m: string) => void warnings.push(m) },
    });
    await report(approval);
    expect(warnings.join()).toContain('onAttention failed');
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(1);
  });

  it('a run failure reported over the WebSocket channel fires one attention', async () => {
    const seen: Attention[] = [];
    await setup({ onAttention: (a) => void seen.push(a) });
    const ch = await hub.agentChannel(new Request('https://site.test/uncage/agent/ws', { headers: { authorization: 'Bearer tok' } }));
    if (ch instanceof Response) throw new Error(`expected a channel, got ${ch.status}`);
    const V = [1, 0];
    const send = async (f: unknown) => JSON.parse((await ch.receive(JSON.stringify(f)))!) as Record<string, unknown>;
    expect((await send({ v: V, t: 'hello', id: 'h1', protocol: { min: [1, 0], max: [1, 0] }, agentVersion: '1', name: 'n', os: 'o', runtimes: [] })).t).toBe('welcome');
    const failed = { seq: 1, at: AT, kind: 'event', sessionId: 's1', type: 'run.failed', runId: 'r1', payload: { runId: 'r1', error: { code: 'internal', message: 'boom' } } };
    expect(await send({ v: V, t: 'reports', id: 'r1', from: 0, reports: [failed] })).toMatchObject({ t: 'ack', cursor: 1 });
    // The same report again (a resend after a reconnect) fires nothing more.
    await send({ v: V, t: 'reports', id: 'r2', from: 0, reports: [failed] });
    await hub.idle();
    expect(seen).toEqual([{ kind: 'run.failed', userId: 'u1', sessionId: 's1', runId: 'r1', deepLink: '/sessions/s1' }]);
  });

  it('a startRun the agent refused (failQueuedRun) fires one run.failed attention', async () => {
    const seen: Attention[] = [];
    await setup({ onAttention: (a) => void seen.push(a) });
    await store.tx(async (t) => {
      await t.insertRun({ id: 'rq', sessionId: 's1', state: 'queued', createdAt: AT, tools: [] });
      await t.appendCommand('m1', { id: 'sr1', op: 'startRun', args: { sessionId: 's1', runId: 'rq' }, at: AT });
    });
    const refused = { kind: 'commandResult', commandId: 'sr1', ok: false, error: { code: 'grant_denied', message: 'no' } };
    await report(refused);
    await report(refused);
    expect(seen).toEqual([{ kind: 'run.failed', userId: 'u1', sessionId: 's1', runId: 'rq', deepLink: '/sessions/s1' }]);
    expect((await store.tx((t) => t.getRun('rq')))?.state).toBe('failed');
  });
});
