import type { HubEvent } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHubHarness, type HubHarness } from './hub-harness.js';
import type { StoreFactory } from './store-contract.js';

const USER = 'u1';
const ROUNDS = 8;

type Json = Record<string, unknown> & { code?: string };

/**
 * Hub-level races that only a store with real concurrency can lose: run them against every store
 * (PGlite serializes transactions; a real Postgres pool does not). Two hub nodes share the store;
 * the agent talks to node 0, the browser to node 1.
 */
export function kernelScenarios(make: StoreFactory): void {
  let h: HubHarness;
  let cleanup: (() => Promise<void>) | undefined;
  let reportSeq = 0;
  let sessionId: string;

  const browser = (method: string, path: string, body?: unknown) =>
    h.fetchAs(USER, 1)(`${h.baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  /** One reports POST continuing the agent's own seq; resolves with its status. */
  const report = async (reports: Array<Record<string, unknown>>) => {
    const from = reportSeq;
    const numbered = reports.map((r) => ({ at: new Date().toISOString(), sessionId, ...r, seq: ++reportSeq }));
    const res = await h.fetchAs(USER, 0)(`${h.baseUrl}/agent/reports`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.machineToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, reports: numbered }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const event = (type: string, payload: unknown, runId?: string) => ({ kind: 'event', type, payload, ...(runId ? { runId } : {}) });

  const startRun = async (key: string): Promise<string> => {
    const res = await browser('POST', `/api/sessions/${sessionId}/runs`, { prompt: 'p', idempotencyKey: key });
    expect(res.status).toBe(202);
    return ((await res.json()) as { run: { id: string } }).run.id;
  };
  const runEvents = async (runId: string): Promise<HubEvent[]> =>
    (await h.store.tx((t) => t.readEvents(sessionId, 0, 10_000))).filter((e) => e.runId === runId);
  const commandsFor = async (op: string, pred: (args: Record<string, unknown>) => boolean) =>
    (await h.store.tx((t) => t.readCommands(h.machineId, 0, 10_000))).filter(
      (c) => c.op === op && pred(c.args as Record<string, unknown>),
    );

  beforeEach(async () => {
    const made = await make();
    cleanup = made.cleanup;
    h = await startHubHarness({ nodes: 2, user: USER, store: made.store, longPollMs: 50, pollIntervalMs: 20 });
    reportSeq = 0;
    const created = await browser('POST', '/api/sessions', { machineId: h.machineId, runtime: 'fake' });
    expect(created.status).toBe(201);
    sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const ready = await report([{ kind: 'commandResult', commandId: `session:${sessionId}`, ok: true }]);
    expect(ready.json).toEqual({ cursor: 1, skipped: 0 });
  });
  afterEach(async () => {
    await h?.close();
    await h?.store.close();
    await cleanup?.();
    cleanup = undefined;
  });

  describe('kernel scenarios', () => {
    it('10 concurrent decisions on two nodes: one winner, one decide command, one approval.resolved', async () => {
      const runId = await startRun('k1');
      await report([event('run.started', { run: { id: runId, sessionId } }, runId)]);
      await report([event('approval.requested', { approval: { id: 'apr_1', title: 'ok?' } }, runId)]);
      const out = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          h.fetchAs(USER, i % 2)(`${h.baseUrl}/api/approvals/apr_1/decision`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: i % 3 ? 'allow' : 'deny' }),
          }),
        ),
      );
      const statuses = out.map((r) => r.status).sort();
      expect(statuses).toEqual([200, ...Array(9).fill(409)]);
      const bodies = (await Promise.all(out.map((r) => r.json()))) as Json[];
      expect(bodies.filter((b) => b.code === 'approval_already_decided')).toHaveLength(9);
      expect(await commandsFor('decide', (a) => a.approvalId === 'apr_1')).toHaveLength(1);
      expect((await runEvents(runId)).filter((e) => e.type === 'approval.resolved')).toHaveLength(1);
    });

    it('agent reports racing a browser cancel: one terminal state, one terminal event, no deadlock', { timeout: 60_000 }, async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const runId = await startRun(`cancel-${i}`);
        const [agent, cancel] = await Promise.all([
          report([
            event('run.started', { run: { id: runId, sessionId } }, runId),
            event('message.delta', { messageId: 'm', chunkIndex: 0, text: 'x' }, runId),
            event('run.completed', { runId, durationMs: 1 }, runId),
          ]),
          browser('POST', `/api/runs/${runId}/cancel`),
        ]);
        expect(agent.status).toBe(200);
        expect([202, 409]).toContain(cancel.status);
        const run = await h.store.tx((t) => t.getRun(runId));
        expect(['completed', 'cancelled']).toContain(run!.state);
        const terminal = (await runEvents(runId)).filter((e) => ['run.completed', 'run.cancelled', 'run.failed'].includes(e.type));
        expect(terminal.map((e) => e.type)).toEqual([`run.${run!.state}`]);
        expect(await commandsFor('cancelRun', (a) => a.runId === runId)).toHaveLength(cancel.status === 202 ? 1 : 0);
        if (cancel.status === 409) expect(((await cancel.json()) as Json).code).toBe('run_not_active');
      }
    });

    it('agent reports racing a browser decision: a decision is sent iff it was accepted', { timeout: 60_000 }, async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const runId = await startRun(`decide-${i}`);
        const approvalId = `apr_${i}`;
        await report([
          event('run.started', { run: { id: runId, sessionId } }, runId),
          event('approval.requested', { approval: { id: approvalId, title: 'ok?' } }, runId),
        ]);
        const [agent, decision] = await Promise.all([
          report([event('run.completed', { runId, durationMs: 1 }, runId)]),
          browser('POST', `/api/approvals/${approvalId}/decision`, { decision: 'allow' }),
        ]);
        expect(agent.status).toBe(200);
        expect([200, 409]).toContain(decision.status);
        const approval = await h.store.tx((t) => t.getApproval(h.machineId, approvalId));
        const sent = await commandsFor('decide', (a) => a.approvalId === approvalId);
        if (decision.status === 200) {
          expect(approval!.decision).toBe('allow');
          expect(sent).toHaveLength(1);
        } else {
          expect(((await decision.json()) as Json).code).toBe('run_not_active');
          expect(approval!.decision).toBeUndefined();
          expect(sent).toEqual([]);
        }
        expect((await h.store.tx((t) => t.getRun(runId)))!.state).toBe('completed');
      }
    });
  });
}
