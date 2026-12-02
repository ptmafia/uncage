import { TransportError, type AgentTransport } from '@uncage/agent';
import { PROTOCOL, type AgentHelloRequest, type Report } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HubHarnessOptions } from './hub-harness.js';
import { startNodeHub, type NodeHub } from './node-hub.js';

const USER = 'u1';
const HELLO: AgentHelloRequest = { protocol: PROTOCOL, agentVersion: '1.0.0-test', name: 'contract', os: 'test', runtimes: [] };

/** What `transportContract` hands its factory: one http base URL per node (incl. basePath) and the machine token. */
export type TransportTarget = { urls: string[]; token: string };

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
}

async function transportError(p: Promise<unknown>): Promise<TransportError> {
  const e = await rejection(p);
  expect(e).toBeInstanceOf(TransportError);
  return e as TransportError;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The agent transport contract (I6): every `AgentTransport` must pass it against a real hub served
 * over `node:http` (and WebSocket). Each test starts its own `startNodeHub` (long-poll 300 ms).
 */
export function transportContract(
  name: string,
  make: (h: TransportTarget) => AgentTransport,
  opts: HubHarnessOptions = {},
): void {
  describe(`transport contract: ${name}`, () => {
    let nh: NodeHub;
    let open: AgentTransport[] = [];

    const transport = (token = nh.harness.machineToken) => {
      const t = make({ urls: nh.urls, token });
      open.push(t);
      return t;
    };

    /** Creates a session through the browser API: appends a `createSession` command and wakes pulls. */
    const createSession = async (): Promise<string> => {
      const res = await nh.harness.fetchAs(USER)(`${nh.harness.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: nh.harness.machineId, runtime: 'fake' }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { session: { id: string } }).session.id;
    };

    const started = (seq: number, sessionId: string): Report => ({
      seq,
      at: new Date().toISOString(),
      kind: 'event',
      sessionId,
      type: 'message.started',
      payload: { messageId: `msg_${seq}`, role: 'assistant' },
    });

    const storedStarts = async (sessionId: string) =>
      (await nh.harness.store.tx((t) => t.readEvents(sessionId, 0, 1000))).filter((e) => e.type === 'message.started');

    beforeEach(async () => {
      nh = await startNodeHub({ longPollMs: 300, pollIntervalMs: 50, user: USER, ...opts });
      open = [];
    });
    afterEach(async () => {
      await Promise.allSettled(open.map((t) => t.close()));
      await nh?.close();
    });

    it('hello negotiates [1, 0] and returns both cursors', async () => {
      const t = transport();
      expect(await t.hello(HELLO)).toMatchObject({ protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 });
      const sessionId = await createSession();
      expect(await t.post(0, [started(1, sessionId), started(2, sessionId)])).toEqual({ cursor: 2, skipped: 0 });
      expect(await t.hello(HELLO)).toMatchObject({ protocol: [1, 0], reportCursor: 2, commandCursorHint: 1 });
    });

    it('a bad token is unauthorized', async () => {
      const e = await transportError(transport('tok_not_a_machine').hello(HELLO));
      expect(e.kind).toBe('unauthorized');
      expect(e.status).toBe(401);
    });

    it('an incompatible range is incompatible with both ranges', async () => {
      const agent = { min: [9, 0] as const, max: [9, 0] as const };
      const e = await transportError(transport().hello({ ...HELLO, protocol: agent }));
      expect(e.kind).toBe('incompatible');
      expect(e.status).toBe(409);
      expect(e.body?.details).toEqual({ hub: PROTOCOL, agent: { min: [9, 0], max: [9, 0] } });
    });

    it('pull wakes on a new command and returns [] at longPollMs', async () => {
      const t = transport();
      await t.hello(HELLO);
      const pulled = t.pull(0, new AbortController().signal);
      await sleep(50);
      const sessionId = await createSession();
      const commands = await pulled;
      expect(commands.map((c) => [c.seq, c.op])).toEqual([[1, 'createSession']]);
      expect((commands[0]?.args as { sessionId?: string }).sessionId).toBe(sessionId);

      const t0 = Date.now();
      expect(await t.pull(1, new AbortController().signal)).toEqual([]);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    });

    it('post is idempotent on overlap and reports a gap with the cursor', async () => {
      const t = transport();
      await t.hello(HELLO);
      const s = await createSession();
      expect(await t.post(0, [started(1, s), started(2, s)])).toEqual({ cursor: 2, skipped: 0 });
      expect(await t.post(1, [started(2, s), started(3, s)])).toEqual({ cursor: 3, skipped: 0 });
      const e = await transportError(t.post(5, [started(6, s)]));
      expect(e.kind).toBe('gap');
      expect(e.cursor).toBe(3);
      expect(e.status).toBe(409);
      expect((await storedStarts(s)).length).toBe(3);
    });

    it('a lost reply is recovered by an overlapping re-post', async () => {
      const t = transport();
      await t.hello(HELLO);
      const s = await createSession();
      const batch = [started(1, s), started(2, s)];
      expect(await t.post(0, batch)).toEqual({ cursor: 2, skipped: 0 });
      // The reply was "lost": the agent re-posts the same batch from its old cursor.
      expect(await t.post(0, batch)).toEqual({ cursor: 2, skipped: 0 });
      expect((await storedStarts(s)).map((e) => (e.payload as { messageId: string }).messageId)).toEqual(['msg_1', 'msg_2']);
    });

    it('pull and post run concurrently on one transport', async () => {
      const t = transport();
      await t.hello(HELLO);
      const s = await createSession();
      let pullDone = false;
      const pulled = t.pull(1, new AbortController().signal).then((c) => ((pullDone = true), c));
      await sleep(30);
      expect(await t.post(0, [started(1, s)])).toEqual({ cursor: 1, skipped: 0 });
      expect(pullDone).toBe(false);
      await createSession();
      expect((await pulled).map((c) => c.seq)).toEqual([2]);
    });

    it('an aborted pull rejects with AbortError and the transport stays usable', async () => {
      const t = transport();
      await t.hello(HELLO);
      const ac = new AbortController();
      const pulled = t.pull(0, ac.signal);
      await sleep(30);
      ac.abort();
      const e = await rejection(pulled);
      expect(e).not.toBeInstanceOf(TransportError);
      expect((e as Error).name).toBe('AbortError');

      const s = await createSession();
      expect(await t.post(0, [started(1, s)])).toEqual({ cursor: 1, skipped: 0 });
      expect((await t.pull(0, new AbortController().signal)).map((c) => c.seq)).toEqual([1]);
    });

    it('connection loss mid-pull is retryable and loses nothing', async () => {
      const t = transport();
      await t.hello(HELLO);
      const pulled = t.pull(0, new AbortController().signal);
      await sleep(50);
      nh.dropConnections(0);
      const e = await transportError(pulled);
      expect(e.kind).toBe('unavailable');

      await createSession();
      await t.hello(HELLO);
      expect((await t.pull(0, new AbortController().signal)).map((c) => [c.seq, c.op])).toEqual([[1, 'createSession']]);
    });

    it('a machine revoked after hello is unauthorized on the next call', async () => {
      const t = transport();
      await t.hello(HELLO);
      const s = await createSession();
      const revokedAt = new Date().toISOString();
      await nh.harness.store.tx((tx) => tx.updateMachine(nh.harness.machineId, { revokedAt }));
      const e = await transportError(t.post(0, [started(1, s)]));
      expect(e.kind).toBe('unauthorized');
      expect(e.status).toBe(401);
      const again = await transportError(t.hello(HELLO));
      expect(again.kind).toBe('unauthorized');
    });
  });
}
