import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryBus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore, HubTx } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const base = { agentVersion: '1.0.0', protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT };
const getUser: HubOptions['getUser'] = async (req) => {
  const id = req.headers.get('x-user');
  return id ? { id } : null;
};

type DecideJson = { code?: string; details?: { decision?: string }; approval: { decision?: string } };
let store: HubStore;
let hubs: Hub[];
const make = () =>
  createHub({ publicUrl: 'https://site.test', getUser, store, bus: memoryBus(), now: () => NOW, longPollMs: 50, pollIntervalMs: 20 });
const decide = async (hub: Hub, id: string, body: unknown, user: string | null = 'u1') => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (user) headers['x-user'] = user;
  const res = (await hub.handle(
    new Request(`https://site.test/uncage/api/approvals/${id}/decision`, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  ))!;
  return { status: res.status, json: (await res.json()) as DecideJson };
};
const commands = () => store.tx((t) => t.readCommands('m1', 0, 100));

beforeEach(async () => {
  store = await pgliteHubStore({});
  await insertMachineWithToken(store, 'tok1', { ...base, id: 'm1', userId: 'u1', name: 'laptop', os: 'linux' });
  await insertMachineWithToken(store, 'tok2', { ...base, id: 'm2', userId: 'u1', name: 'old', os: 'linux', revokedAt: AT });
  await store.tx(async (t) => {
    await t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
    await t.insertSession({ id: 's2', userId: 'u1', machineId: 'm2', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
    await t.insertRun({ id: 'r1', sessionId: 's1', state: 'running', createdAt: AT, tools: [] });
    await t.insertRun({ id: 'r2', sessionId: 's2', state: 'running', createdAt: AT, tools: [] });
    await t.insertApproval({ id: 'a1', sessionId: 's1', runId: 'r1', machineId: 'm1', title: 'Run rm', createdAt: AT });
    await t.insertApproval({ id: 'a2', sessionId: 's2', runId: 'r2', machineId: 'm2', title: 'x', createdAt: AT });
  });
  hubs = [make(), make()];
});
afterEach(async () => {
  for (const h of hubs) await h.close();
  await store.close();
});

describe('approvals', () => {
  it('concurrent decisions: one winner, one command', async () => {
    const out = await Promise.all(
      Array.from({ length: 10 }, (_, i) => decide(hubs[i % 2]!, 'a1', { decision: i % 3 ? 'allow' : 'deny' })),
    );
    expect(out.filter((r) => r.status === 200)).toHaveLength(1);
    const lost = out.filter((r) => r.status === 409);
    expect(lost).toHaveLength(9);
    const winner = out.find((r) => r.status === 200)!.json.approval;
    for (const r of lost) {
      expect(r.json.code).toBe('approval_already_decided');
      expect(r.json.details?.decision).toBe(winner.decision);
    }
    const cmds = (await commands()).filter((c) => c.op === 'decide');
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ id: 'decide:a1', args: { approvalId: 'a1', decision: winner.decision } });
    const evs = (await store.tx((t) => t.readEvents('s1', 0, 100))).filter((e) => e.type === 'approval.resolved');
    expect(evs).toHaveLength(1);
    expect(evs[0]!.payload).toMatchObject({ approvalId: 'a1', decision: winner.decision, decidedBy: 'u1' });
  });

  it('a decision for another user’s approval is 404', async () => {
    expect((await decide(hubs[0]!, 'a1', { decision: 'allow' }, 'u2')).status).toBe(404);
    expect((await decide(hubs[0]!, 'nope', { decision: 'allow' })).status).toBe(404);
    expect((await decide(hubs[0]!, 'a1', { decision: 'allow' }, null)).status).toBe(401);
    expect(await commands()).toEqual([]);
  });

  it('rejects an invalid decision with 400', async () => {
    for (const body of [{}, { decision: 'maybe' }, '{nope']) {
      expect((await decide(hubs[0]!, 'a1', body)).status).toBe(400);
    }
    expect(await commands()).toEqual([]);
  });

  it('deciding an approval whose run has ended is 409 run_not_active: no decision, no command', async () => {
    for (const state of ['completed', 'failed', 'cancelled', 'incomplete'] as const) {
      await store.tx(async (t) => {
        await t.insertRun({ id: `r-${state}`, sessionId: 's1', state: 'queued', createdAt: AT, tools: [] });
        await t.transitionRun(`r-${state}`, ['queued'], state, AT);
        await t.insertApproval({ id: `a-${state}`, sessionId: 's1', runId: `r-${state}`, machineId: 'm1', title: 'x', createdAt: AT });
      });
      const r = await decide(hubs[0]!, `a-${state}`, { decision: 'allow' });
      expect(r.status, state).toBe(409);
      expect(r.json.code).toBe('run_not_active');
      expect((await store.tx((t) => t.getApproval('m1', `a-${state}`)))!.decision).toBeUndefined();
    }
    expect(await commands()).toEqual([]);
  });

  it('approval ids are per machine: the same id on two of the user’s machines needs machineId', async () => {
    await insertMachineWithToken(store, 'tok3', { ...base, id: 'm3', userId: 'u1', name: 'desk', os: 'linux' });
    await store.tx(async (t) => {
      await t.insertSession({ id: 's3', userId: 'u1', machineId: 'm3', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
      await t.insertRun({ id: 'r3', sessionId: 's3', state: 'running', createdAt: AT, tools: [] });
      await t.insertApproval({ id: 'a1', sessionId: 's3', runId: 'r3', machineId: 'm3', title: 'same id', createdAt: AT });
    });
    const amb = await decide(hubs[0]!, 'a1', { decision: 'allow' });
    expect(amb.status).toBe(400);
    expect(amb.json.code).toBe('invalid_request');
    const ok = await decide(hubs[0]!, 'a1', { decision: 'deny', machineId: 'm3' });
    expect(ok.status).toBe(200);
    expect(ok.json.approval).toMatchObject({ machineId: 'm3', decision: 'deny' });
    expect(await store.tx((t) => t.getApproval('m1', 'a1'))).not.toHaveProperty('decision');
    expect((await store.tx((t) => t.readCommands('m3', 0, 10))).map((c) => c.id)).toEqual(['decide:a1']);
    expect(await commands()).toEqual([]);
    expect((await decide(hubs[0]!, 'a1', { decision: 'allow', machineId: 'm4' })).status).toBe(404);
  });

  it('another user cannot reach an approval by reusing its id on their machine', async () => {
    await insertMachineWithToken(store, 'tok5', { ...base, id: 'm5', userId: 'u2', name: 'x', os: 'linux' });
    await store.tx(async (t) => {
      await t.insertSession({ id: 's5', userId: 'u2', machineId: 'm5', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT });
      await t.insertRun({ id: 'r5', sessionId: 's5', state: 'running', createdAt: AT, tools: [] });
      await t.insertApproval({ id: 'a1', sessionId: 's5', runId: 'r5', machineId: 'm5', title: 'theirs', createdAt: AT });
    });
    // each user decides only their own a1
    expect((await decide(hubs[0]!, 'a1', { decision: 'allow' })).json.approval).toMatchObject({ machineId: 'm1' });
    expect((await decide(hubs[0]!, 'a1', { decision: 'deny' }, 'u2')).json.approval).toMatchObject({ machineId: 'm5', decision: 'deny' });
  });

  it('a revoked machine’s approval is 404', async () => {
    expect((await decide(hubs[0]!, 'a2', { decision: 'allow' })).status).toBe(404);
  });
});

describe('decide race', () => {
  it('a decision that lost the race answers approval_already_decided even when the run ended', async () => {
    const { decide: decideTx } = await import('./approvals.js');
    const base0 = { id: 'a1', sessionId: 's1', runId: 'r1', machineId: 'm1', title: 't', createdAt: AT };
    const decided = { ...base0, decision: 'deny' as const, decidedBy: 'u2', decidedAt: AT };
    let locked = false;
    const t = {
      findApprovalsById: async () => [base0],
      getSession: async () => ({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'x', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT }),
      lockMachine: async () => {
        locked = true;
        return { id: 'm1', protocol: [1, 0] };
      },
      getApproval: async () => (locked ? decided : base0),
      getRun: async () => ({ id: 'r1', sessionId: 's1', state: 'completed', createdAt: AT, tools: [] }),
      decideApproval: async () => 'lost',
    } as unknown as HubTx;
    expect((await decideTx(t, 'a1', 'allow', 'u1', NOW)).outcome).toBe('lost');
  });
});
