import { CommandArgsSchemas, DEFAULT_MANIFEST, manifestHash, type HubEvent } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerBrowserRoutes } from './browser-api.js';
import { sseFrame } from './sse.js';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { createRouter } from './http/router.js';
import { silentLogger } from './logger.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore, HubTx, RunRecord, RunState, SessionRecord } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const TOKEN = 'tok_m1';
const base = { agentVersion: '1.0.0', protocol: [1, 0] as const, createdAt: AT };

let store: HubStore;
let bus: Bus;
let hub: Hub;
const getUser: HubOptions['getUser'] = async (req) => {
  const id = req.headers.get('x-user');
  return id ? { id } : null;
};
const make = (over: Partial<HubOptions> = {}) =>
  createHub({ publicUrl: 'https://site.test', getUser, store, bus, now: () => NOW, longPollMs: 50, pollIntervalMs: 20, ...over });

beforeEach(async () => {
  store = await pgliteHubStore({});
  bus = memoryBus();
  // m1: u1, seen 30 s ago (online); m2: u1, seen 2 min ago (offline); m3: u1 revoked; m4: u2
  await insertMachineWithToken(store, TOKEN, { ...base, id: 'm1', userId: 'u1', name: 'laptop', os: 'linux', lastSeenAt: '2026-11-16T11:59:30.000Z' });
  await insertMachineWithToken(store, 'tok_m2', { ...base, id: 'm2', userId: 'u1', name: 'desk', os: 'darwin', lastSeenAt: '2026-11-16T11:58:00.000Z' });
  await insertMachineWithToken(store, 'tok_m3', { ...base, id: 'm3', userId: 'u1', name: 'old', os: 'win32', lastSeenAt: AT, revokedAt: AT });
  await insertMachineWithToken(store, 'tok_m4', { ...base, id: 'm4', userId: 'u2', name: 'theirs', os: 'linux', lastSeenAt: AT });
  await store.tx((t) =>
    t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT }),
  );
  hub = make();
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

const req = (method: string, path: string, opts: { user?: string | null; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
  const user = opts.user === undefined ? 'u1' : opts.user;
  if (user) headers['x-user'] = user;
  return new Request(`https://site.test/uncage${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
    signal: opts.signal,
  });
};
type Body = { session?: SessionRecord; sessions?: SessionRecord[]; run?: RunRecord; events?: HubEvent[]; machines?: unknown[]; code?: string };
const call = async (method: string, path: string, opts: Parameters<typeof req>[2] = {}) => {
  const res = (await hub.handle(req(method, path, opts)))!;
  return { status: res.status, json: (await res.json()) as Body };
};
const commands = (machineId = 'm1') => store.tx((t) => t.readCommands(machineId, 0, 1000));
const events = (sessionId: string) => store.tx((t) => t.readEvents(sessionId, 0, 1000));
const setRun = (id: string, state: RunState) => store.tx((t) => t.insertRun({ id, sessionId: 's1', state, createdAt: AT, tools: [] }));

/** Parses SSE text into frames; comment lines (`: ping`) become `{ comment }`. */
function parseSse(text: string): Array<{ id?: string; event?: string; data?: string; comment?: string }> {
  return text
    .split('\n\n')
    .filter((b) => b.length > 0)
    .map((block) => {
      const f: { id?: string; event?: string; data?: string; comment?: string } = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) f.comment = line.slice(1).trim();
        else {
          const i = line.indexOf(':');
          const k = line.slice(0, i) as 'id' | 'event' | 'data';
          f[k] = line.slice(i + 1).replace(/^ /, '');
        }
      }
      return f;
    });
}

const agentReport = (from: number, reports: unknown[]) =>
  hub.handle(
    new Request('https://site.test/uncage/agent/reports', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, reports }),
    }),
  );
const delta = (seq: number) => ({ seq, at: AT, kind: 'event', sessionId: 's1', type: 'message.delta', payload: { messageId: 'x', chunkIndex: seq, text: `t${seq}` } });

describe('DELETE /api/sessions/:id', () => {
  it.each(['queued', 'running'] as const)('refuses a %s run without deleting the session', async (state) => {
    await setRun('active', state);
    const result = await call('DELETE', '/api/sessions/s1');
    expect(result).toMatchObject({ status: 409, json: { code: 'session_busy' } });
    expect(await store.tx((t) => t.getSession('s1'))).not.toBeNull();
  });

  it('removes owned session data and obsolete commands while preserving cancellation and the machine cursor', async () => {
    await setRun('finished', 'cancelled');
    await store.tx(async (t) => {
      await t.insertApproval({ id: 'a1', sessionId: 's1', runId: 'finished', machineId: 'm1', title: 'Approve', createdAt: AT });
      await t.insertToolCall({ id: 't1', sessionId: 's1', runId: 'finished', machineId: 'm1', name: 'tool', input: {}, state: 'pending', createdAt: AT });
      await t.appendEvent({ sessionId: 's1', v: [1, 0], type: 'run.cancelled', runId: 'finished', at: AT, payload: { runId: 'finished' } });
      await t.appendCommand('m1', { id: 'other', op: 'updateSettings', args: { sessionId: 's2' }, at: AT });
      await t.appendCommand('m1', { id: 'cancel:finished', op: 'cancelRun', args: { runId: 'finished' }, at: AT });
      await t.appendCommand('m1', { id: 'run:s1:key', op: 'startRun', args: { sessionId: 's1', runId: 'finished', prompt: 'removed' }, at: AT });
      await t.appendCommand('m1', { id: 'decide:a1', op: 'decide', args: { approvalId: 'a1', decision: 'allow' }, at: AT });
      await t.appendCommand('m1', { id: 'tool:t1', op: 'toolResult', args: { toolCallId: 't1', ok: true }, at: AT });
    });

    expect((await call('DELETE', '/api/sessions/s1', { user: 'u2' })).status).toBe(404);
    expect((await call('DELETE', '/api/sessions/s1', { headers: { origin: 'https://other.test' } })).status).toBe(403);
    expect((await hub.handle(req('DELETE', '/api/sessions/s1')))?.status).toBe(204);
    expect((await call('DELETE', '/api/sessions/s1')).status).toBe(404);
    expect((await call('GET', '/api/sessions')).json.sessions).toEqual([]);
    expect(await events('s1')).toEqual([]);
    expect(await store.tx((t) => t.getRun('finished'))).toBeNull();
    expect(await store.tx((t) => t.getApproval('m1', 'a1'))).toBeNull();
    expect(await store.tx((t) => t.getToolCall('m1', 't1'))).toBeNull();
    expect((await commands()).map((c) => c.id)).toEqual(['other', 'cancel:finished']);
    expect(await store.tx((t) => t.lastCommandSeq('m1'))).toBe(5);
  });

  it('ends an open event stream and returns 404 to subsequent readers', async () => {
    await hub.close();
    hub = make({ longPollMs: 5000 });
    const stream = await hub.handle(req('GET', '/api/sessions/s1/events', { headers: { accept: 'text/event-stream' } }));
    expect(stream?.status).toBe(200);
    const reader = stream!.body!.getReader();
    try {
      const poll = call('GET', '/api/sessions/s1/events');
      expect((await hub.handle(req('DELETE', '/api/sessions/s1')))?.status).toBe(204);
      expect(await poll).toMatchObject({ status: 404, json: { code: 'not_found' } });
      expect((await reader.read()).done).toBe(true);
      expect((await call('GET', '/api/sessions/s1/events')).status).toBe(404);
    } finally {
      await reader.cancel();
    }
  });
});

describe('auth', () => {
  it('every browser route needs a user', async () => {
    for (const [m, p] of [['GET', '/api/machines'], ['GET', '/api/sessions'], ['POST', '/api/sessions'], ['POST', '/api/sessions/s1/runs'], ['POST', '/api/runs/r1/cancel'], ['GET', '/api/sessions/s1/events'], ['POST', '/api/sessions/s1/settings'], ['GET', '/api/site'], ['GET', '/api/files/f1']] as const) {
      const r = await call(m, p, { user: null, body: m === 'POST' ? {} : undefined });
      expect(r.status, `${m} ${p}`).toBe(401);
      expect(r.json.code).toBe('unauthorized');
    }
  });
});

describe('CSRF', () => {
  const posts = [
    ['/api/sessions', { machineId: 'm1', runtime: 'claude' }],
    ['/api/sessions/s1/runs', { prompt: 'x', idempotencyKey: 'k' }],
    ['/api/runs/r1/cancel', undefined],
    ['/api/approvals/a1/decision', { decision: 'allow' }],
  ] as const;

  it('browser POSTs need content-type application/json (415 otherwise) and write nothing', async () => {
    await setRun('r1', 'running');
    for (const [p, body] of posts) {
      for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '']) {
        const r = await call('POST', p, { body: body ?? {}, headers: { 'content-type': ct } });
        expect(r.status, `${p} ${ct}`).toBe(415);
        expect(r.json.code).toBe('invalid_request');
      }
      const ok = await call('POST', p, { body: body ?? {}, headers: { 'content-type': 'Application/JSON; charset=utf-8' } });
      expect(ok.status, p).not.toBe(415);
    }
  });

  it('a present Origin must be the origin of publicUrl (403 otherwise)', async () => {
    await setRun('r1', 'running');
    const before = (await commands()).length;
    for (const [p, body] of posts) {
      for (const origin of ['https://evil.test', 'http://site.test', 'https://site.test:8443', 'null']) {
        const r = await call('POST', p, { body, headers: { origin } });
        expect(r.status, `${p} ${origin}`).toBe(403);
        expect(r.json.code).toBe('unauthorized');
      }
    }
    expect(await commands()).toHaveLength(before);
    expect((await call('POST', '/api/runs/r1/cancel', { headers: { origin: 'https://site.test' } })).status).toBe(202);
    // GETs are not checked (they change nothing)
    expect((await call('GET', '/api/sessions', { headers: { origin: 'https://evil.test' } })).status).toBe(200);
  });
});

describe('path ids the database cannot store', () => {
  it('ids containing %00 or a lone surrogate are 404, not 500', async () => {
    for (const id of ['%00', 's1%00', '%ED%A0%80']) {
      for (const [m, p, body] of [
        ['GET', `/api/sessions/${id}/events?after=0`, undefined],
        ['POST', `/api/sessions/${id}/runs`, { prompt: 'x', idempotencyKey: 'k' }],
        ['POST', `/api/runs/${id}/cancel`, undefined],
        ['POST', `/api/approvals/${id}/decision`, { decision: 'allow' }],
      ] as const) {
        const r = await call(m, p, { body });
        expect(r.status, `${m} ${p}`).toBeOneOf([400, 404]);
        if (id !== '%ED%A0%80') expect(r.status, `${m} ${p}`).toBe(404);
      }
    }
  });
});

describe('GET /api/machines', () => {
  it('lists the user’s live machines with online = seen within 60 s', async () => {
    const r = await call('GET', '/api/machines');
    expect(r).toEqual({
      status: 200,
      json: {
        machines: [
          // Machines stored without pairing data (pre-phase-4 rows) show null ip / connectedVia and no grant.
          { id: 'm1', name: 'laptop', os: 'linux', lastSeenAt: '2026-11-16T11:59:30.000Z', online: true, createdAt: AT, ip: null, connectedVia: null },
          { id: 'm2', name: 'desk', os: 'darwin', lastSeenAt: '2026-11-16T11:58:00.000Z', online: false, createdAt: AT, ip: null, connectedVia: null },
        ],
      },
    });
  });
});

describe('POST /api/sessions', () => {
  it('creating a session appends session.created and a createSession command in one tx', async () => {
    const hints: string[] = [];
    bus.subscribe({ kind: 'machine', id: 'm1' }, (seq) => hints.push(`machine:${seq}`));
    const r = await call('POST', '/api/sessions', { body: { machineId: 'm1', runtime: 'claude', title: 'Fix it' } });
    expect(r.status).toBe(201);
    const session = r.json.session!;
    expect(session).toMatchObject({ userId: 'u1', machineId: 'm1', runtime: 'claude', title: 'Fix it', status: 'pending', lastSeq: 1, createdAt: NOW.toISOString() });
    expect(session.id).toMatch(/^ses_[A-Za-z0-9]{16,}$/);
    bus.subscribe({ kind: 'session', id: session.id }, () => hints.push('late-session'));

    const evs = await events(session.id);
    expect(evs).toEqual([
      { seq: 1, sessionId: session.id, type: 'session.created', v: [1, 0], at: NOW.toISOString(), payload: { session: { id: session.id, title: 'Fix it', machineId: 'm1', runtime: 'claude', status: 'pending' } } },
    ]);
    const cmds = await commands();
    expect(cmds).toEqual([{ seq: 1, id: `session:${session.id}`, op: 'createSession', args: { sessionId: session.id, runtime: 'claude', title: 'Fix it' }, at: NOW.toISOString() }]);
    expect(CommandArgsSchemas.createSession.safeParse(cmds[0]!.args).success).toBe(true);
    expect(hints).toEqual(['machine:1']);
    expect((await call('GET', '/api/sessions')).json.sessions!.map((s) => s.id)).toEqual(['s1', session.id]);
  });

  it('is 404 for another user’s, a revoked or an unknown machine and writes nothing', async () => {
    for (const machineId of ['m4', 'm3', 'nope']) {
      const r = await call('POST', '/api/sessions', { body: { machineId, runtime: 'claude' } });
      expect(r.status, machineId).toBe(404);
      expect(r.json.code).toBe('not_found');
    }
    for (const m of ['m3', 'm4']) expect(await commands(m)).toEqual([]);
    expect((await call('GET', '/api/sessions')).json.sessions).toHaveLength(1);
  });

  it('re-reads the machine under the lock: revoked after the first read is 404 and writes nothing', async () => {
    await store.tx((t) => t.updateMachine('m1', { revokedAt: AT }));
    // the first getMachine in each tx returns a stale copy without revokedAt (a revoke racing the request)
    const stale: HubStore = {
      shared: store.shared,
      blobs: store.blobs,
      close: () => store.close(),
      tx: (fn) =>
        store.tx((t) => {
          let first = true;
          const getMachine: HubTx['getMachine'] = async (id) => {
            const m = await t.getMachine(id);
            if (!first || !m) return m;
            first = false;
            return { ...m, revokedAt: undefined };
          };
          return fn(Object.assign(Object.create(t) as HubTx, { getMachine }));
        }),
    };
    await hub.close();
    hub = make({ store: stale });
    const r = await call('POST', '/api/sessions', { body: { machineId: 'm1', runtime: 'claude' } });
    expect(r.status).toBe(404);
    expect(await commands()).toEqual([]);
    expect((await call('GET', '/api/sessions')).json.sessions).toHaveLength(1);
  });

  it('rejects a malformed body with 400', async () => {
    for (const body of ['{x', {}, { machineId: 'm1' }, { machineId: 'm1', runtime: '' }, { machineId: 'm1', runtime: 'claude', title: 5 }]) {
      const r = await call('POST', '/api/sessions', { body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.code).toBe('invalid_request');
    }
  });
});

describe('GET /api/sessions', () => {
  it('lists only the user’s sessions', async () => {
    expect((await call('GET', '/api/sessions')).json.sessions!.map((s) => s.id)).toEqual(['s1']);
    expect((await call('GET', '/api/sessions', { user: 'u2' })).json).toEqual({ sessions: [] });
  });
});

describe('POST /api/sessions/:id/runs', () => {
  it('startRun is idempotent by idempotencyKey', async () => {
    const tool = { name: 'lookup', description: 'Look up an order', input: z.object({ orderId: z.string() }), requiresConfirmation: true, handler: async () => null };
    await hub.close();
    // maxPermission 'grant': the default permission is then `write` (ledger X28).
    hub = make({ tools: [tool], capabilities: { ...DEFAULT_MANIFEST, tools: ['lookup'], maxPermission: 'grant' } });
    const hints: number[] = [];
    bus.subscribe({ kind: 'machine', id: 'm1' }, (seq) => hints.push(seq));

    const a = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', permission: 'read', idempotencyKey: 'k1' } });
    expect(a.status).toBe(202);
    expect(a.json.run).toEqual({ id: expect.stringMatching(/^run_[A-Za-z0-9]{16,}$/), sessionId: 's1', state: 'queued', createdAt: NOW.toISOString() });
    const again = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', permission: 'read', idempotencyKey: 'k1' } });
    expect(again).toEqual(a);
    await store.tx((t) => t.transitionRun(a.json.run!.id, ['queued'], 'completed', AT));
    // a retry after the run ended still answers that run
    expect((await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', permission: 'read', idempotencyKey: 'k1' } })).json.run!.id).toBe(a.json.run!.id);
    const other = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'more', idempotencyKey: 'k2' } });
    expect(other.status).toBe(202);
    expect(other.json.run!.id).not.toBe(a.json.run!.id);

    const cmds = await commands();
    expect(cmds.map((c) => c.id)).toEqual(['run:s1:k1', 'run:s1:k2']);
    const args = cmds[0]!.args as { tools: Array<{ inputSchema: unknown }> };
    expect(args).toEqual({
      sessionId: 's1',
      runId: a.json.run!.id,
      prompt: 'hi',
      permission: 'read',
      runtime: 'claude',
      settings: {},
      tools: [{ name: 'lookup', description: 'Look up an order', inputSchema: z.toJSONSchema(tool.input, { io: 'input' }), requiresConfirmation: true }],
    });
    expect(args.tools[0]!.inputSchema).toMatchObject({ type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] });
    expect(CommandArgsSchemas.startRun.safeParse(args).success).toBe(true);
    expect((cmds[1]!.args as { permission: string }).permission).toBe('write');
    expect(hints.at(-1)).toBe(2);
    expect(await store.tx((t) => t.getRun(other.json.run!.id))).toMatchObject({ state: 'queued' });
  });

  it('an idempotency key replayed with a different prompt is 409', async () => {
    const a = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'kp' } });
    expect(a.status).toBe(202);
    const diff = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'other', idempotencyKey: 'kp' } });
    expect(diff.status).toBe(409);
    expect(diff.json.code).toBe('invalid_request');
    const same = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'kp' } });
    expect(same.status).toBe(202);
    expect(same.json.run!.id).toBe(a.json.run!.id);
  });

  it('startRun carries runtime and settings', async () => {
    await store.tx((t) =>
      t.insertSession({ id: 's9', userId: 'u1', machineId: 'm1', runtime: 'fake', status: 'ready', settings: { model: 'm' }, lastSeq: 0, createdAt: AT }),
    );
    expect((await call('POST', '/api/sessions/s9/runs', { body: { prompt: 'hi', idempotencyKey: 'k' } })).status).toBe(202);
    expect((await commands())[0]!.args).toMatchObject({ runtime: 'fake', settings: { model: 'm' } });
    expect((await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'k' } })).status).toBe(202);
    expect((await commands()).at(-1)!.args).toMatchObject({ runtime: 'claude', settings: {} });
  });

  it('refuses a second run while one is active with 409 session_busy; a retry of the active one is 202', async () => {
    const a = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'k1' } });
    expect(a.status).toBe(202);
    await store.tx((t) => t.transitionRun(a.json.run!.id, ['queued'], 'running', AT));
    const busy = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'more', idempotencyKey: 'k2' } });
    expect(busy.status).toBe(409);
    expect(busy.json.code).toBe('session_busy');
    expect(await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'k1' } })).toEqual({
      status: 202,
      json: { run: { ...a.json.run, state: 'running' } },
    });
    expect((await commands()).map((c) => c.id)).toEqual(['run:s1:k1']);
  });

  it('refuses a run on a session that is not ready (409) or whose machine is revoked (404), writing nothing', async () => {
    for (const status of ['pending', 'failed'] as const) {
      await store.tx((t) => t.updateSession('s1', { status }));
      const r = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'x', idempotencyKey: `k-${status}` } });
      expect(r.status, status).toBe(409);
      expect(r.json.code).toBe('invalid_request');
    }
    await store.tx(async (t) => {
      await t.updateSession('s1', { status: 'ready' });
      await t.updateMachine('m1', { revokedAt: AT });
    });
    const r = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'x', idempotencyKey: 'k' } });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('not_found');
    expect(await commands()).toEqual([]);
  });

  it('rejects a missing or bad idempotencyKey, prompt or permission with 400', async () => {
    for (const body of [{ prompt: 'x' }, { prompt: 'x', idempotencyKey: '' }, { prompt: 'x', idempotencyKey: 'k'.repeat(129) }, { idempotencyKey: 'k' }, { prompt: 'x', idempotencyKey: 'k', permission: 'root' }]) {
      const r = await call('POST', '/api/sessions/s1/runs', { body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await commands()).toEqual([]);
  });
});

describe('run lifecycle authored by the hub', () => {
  it('startRun appends run.queued (prompt, permission) in the same tx and hints the session log', async () => {
    const hints: number[] = [];
    bus.subscribe({ kind: 'session', id: 's1' }, (seq) => hints.push(seq));
    const a = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', permission: 'read', idempotencyKey: 'k1' } });
    expect(a.status).toBe(202);
    const runId = a.json.run!.id;
    expect(await events('s1')).toEqual([
      { seq: 1, sessionId: 's1', runId, type: 'run.queued', v: [1, 0], at: NOW.toISOString(), payload: { run: { id: runId, state: 'queued' }, prompt: 'hi', permission: 'read' } },
    ]);
    expect(hints).toEqual([1]);
    // a replay appends nothing
    await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', permission: 'read', idempotencyKey: 'k1' } });
    expect(await events('s1')).toHaveLength(1);
  });

  it('cancelling a queued run ends it at once (run.cancelled) and still sends cancelRun; a late run.started is refused', async () => {
    const a = await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'hi', idempotencyKey: 'k1' } });
    const runId = a.json.run!.id;
    const c = await call('POST', `/api/runs/${runId}/cancel`);
    expect(c.status).toBe(202);
    expect(c.json.run).toMatchObject({ id: runId, state: 'cancelled', endedAt: NOW.toISOString() });
    expect((await commands()).map((x) => x.op)).toEqual(['startRun', 'cancelRun']);
    expect((await events('s1')).map((e) => [e.type, e.runId])).toEqual([['run.queued', runId], ['run.cancelled', runId]]);
    expect((await call('POST', `/api/runs/${runId}/cancel`)).status).toBe(409);
    // the agent starts it anyway: the hub refuses the move, and the session takes a new run
    const res = await agentReport(0, [{ seq: 1, at: AT, kind: 'event', sessionId: 's1', runId, type: 'run.started', payload: { run: { id: runId, sessionId: 's1' } } }]);
    expect(await res!.json()).toEqual({ cursor: 1, skipped: 1 });
    expect((await store.tx((t) => t.getRun(runId)))!.state).toBe('cancelled');
    expect((await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'again', idempotencyKey: 'k2' } })).status).toBe(202);
  });
});

describe('POST /api/runs/:id/cancel', () => {
  it('appends one cancelRun for an active run', async () => {
    await setRun('r1', 'running');
    const a = await call('POST', '/api/runs/r1/cancel');
    expect(a).toEqual({ status: 202, json: { run: expect.objectContaining({ id: 'r1', state: 'running' }) } });
    expect((await call('POST', '/api/runs/r1/cancel')).status).toBe(202);
    expect(await commands()).toEqual([{ seq: 1, id: 'cancel:r1', op: 'cancelRun', args: { runId: 'r1' }, at: NOW.toISOString() }]);
  });

  it('cancel on a terminal run is 409 run_not_active', async () => {
    await setRun('r1', 'completed');
    const r = await call('POST', '/api/runs/r1/cancel');
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('run_not_active');
    expect(await commands()).toEqual([]);
    expect((await call('POST', '/api/runs/nope/cancel')).status).toBe(404);
  });
});

describe('GET /api/sessions/:id/events', () => {
  it('another user gets 404 for the session and its events', async () => {
    await setRun('r1', 'running');
    for (const [m, p, body] of [
      ['GET', '/api/sessions/s1/events?after=0', undefined],
      ['POST', '/api/sessions/s1/runs', { prompt: 'x', idempotencyKey: 'k' }],
      ['POST', '/api/runs/r1/cancel', undefined],
    ] as const) {
      const r = await call(m, p, { user: 'u2', body });
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.json.code).toBe('not_found');
    }
    const sse = (await hub.handle(req('GET', '/api/sessions/s1/events', { user: 'u2', headers: { accept: 'text/event-stream' } })))!;
    expect(sse.status).toBe(404);
    expect(await commands()).toEqual([]);
    // the owner reaches the same routes
    expect((await call('GET', '/api/sessions/s1/events?after=0')).status).toBe(200);
    expect((await call('POST', '/api/runs/r1/cancel')).status).toBe(202);
  });

  it('JSON long-poll returns events after the cursor, at most 500, or [] at longPollMs', async () => {
    await store.tx(async (t) => {
      for (let i = 1; i <= 520; i++) await t.appendEvent({ sessionId: 's1', type: 'message.delta', v: [1, 0], at: AT, payload: { messageId: 'x', chunkIndex: i, text: '' } });
    });
    const first = await call('GET', '/api/sessions/s1/events?after=0');
    expect(first.status).toBe(200);
    expect(first.json.events!.map((e) => e.seq)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    const rest = await call('GET', '/api/sessions/s1/events?after=500');
    expect(rest.json.events!.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 501));
    expect(await call('GET', '/api/sessions/s1/events?after=520')).toEqual({ status: 200, json: { events: [] } });
    expect((await call('GET', '/api/sessions/s1/events')).json.events).toHaveLength(500);
    for (const q of ['?after=-1', '?after=x', '?after=1.5']) expect((await call('GET', `/api/sessions/s1/events${q}`)).status, q).toBe(400);
  });

  it('a blank Last-Event-ID counts as absent', async () => {
    await store.tx((t) => t.appendEvent({ sessionId: 's1', type: 'message.delta', v: [1, 0], at: AT, payload: {} }));
    for (const id of ['', '   ']) {
      const r = await call('GET', '/api/sessions/s1/events?after=0', { headers: { 'last-event-id': id } });
      expect(r.status, JSON.stringify(id)).toBe(200);
      expect(r.json.events!.map((e) => e.seq)).toEqual([1]);
    }
    expect((await call('GET', '/api/sessions/s1/events', { headers: { 'last-event-id': 'x' } })).status).toBe(400);
  });

  it('an event type that could break SSE framing gets no event line; ids stay intact', async () => {
    const bad = 'x\nid: 999999\n\nevent: y';
    const e = { seq: 7, sessionId: 's1', type: bad, v: [1, 0] as const, at: AT, payload: {} };
    expect(sseFrame(e)).toBe(`id: 7\ndata: ${JSON.stringify(e)}\n\n`);
    expect(sseFrame({ ...e, type: 'message.delta' })).toBe(`id: 7\nevent: message.delta\ndata: ${JSON.stringify({ ...e, type: 'message.delta' })}\n\n`);

    // stored directly (bypassing ingest's own check) and streamed
    await store.tx(async (t) => {
      await t.appendEvent({ sessionId: 's1', type: bad, v: [1, 0], at: AT, payload: {} });
      await t.appendEvent({ sessionId: 's1', type: 'message.delta', v: [1, 0], at: AT, payload: {} });
    });
    await hub.close();
    hub = make({ streamMaxMs: 150 });
    const res = (await hub.handle(req('GET', '/api/sessions/s1/events', { headers: { accept: 'text/event-stream' } })))!;
    const frames = parseSse(await res.text()).filter((f) => f.comment === undefined);
    expect(frames.map((f) => [f.id, f.event])).toEqual([['1', undefined], ['2', 'message.delta']]);
    expect(JSON.parse(frames[0]!.data!).type).toBe(bad);
  });

  it('JSON long-poll wakes on a new event', async () => {
    await hub.close();
    hub = make({ longPollMs: 5000, pollIntervalMs: 5000 });
    const started = Date.now();
    const p = call('GET', '/api/sessions/s1/events?after=0');
    setTimeout(() => void agentReport(0, [delta(1)]), 50);
    const r = await p;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.json.events!.map((e) => e.seq)).toEqual([1]);
  });

  it('events stream resumes by cursor with no gap or duplicate', async () => {
    await hub.close();
    hub = make({ streamMaxMs: 300, pollIntervalMs: 1000 });
    // the agent reports 50 events, one every 20 ms (~1 s), so they straddle several stream windows
    let reported = 0;
    const agent = (async () => {
      for (let seq = 1; seq <= 50; seq++) {
        await new Promise((r) => setTimeout(r, 20));
        const res = await agentReport(seq - 1, [delta(seq)]);
        expect(res!.status).toBe(200);
        reported = seq;
      }
    })();

    const seqs: number[] = [];
    let windows = 0;
    let lastId: string | undefined;
    while (seqs.length < 50 && windows < 20) {
      windows++;
      const headers: Record<string, string> = { accept: 'text/event-stream' };
      if (lastId !== undefined) headers['last-event-id'] = lastId;
      // `after=0` is always sent: Last-Event-ID must override it
      const started = Date.now();
      const res = (await hub.handle(req('GET', '/api/sessions/s1/events?after=0', { headers })))!;
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
      const text = await res.text(); // ends when the hub closes the stream at streamMaxMs
      expect(Date.now() - started).toBeLessThan(1500);
      for (const f of parseSse(text)) {
        if (f.comment !== undefined) continue;
        const e = JSON.parse(f.data!) as HubEvent;
        expect(f.id).toBe(String(e.seq));
        expect(f.event).toBe(e.type);
        seqs.push(e.seq);
        lastId = f.id;
      }
    }
    await agent;
    expect(reported).toBe(50);
    expect(windows).toBeGreaterThan(1);
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('a stream stops at once on client abort and releases its bus subscription', async () => {
    let subs = 0;
    const counting: Bus = {
      notify: (l, s) => bus.notify(l, s),
      subscribe: (l, cb) => {
        subs++;
        const off = bus.subscribe(l, cb);
        return () => {
          subs--;
          off();
        };
      },
      close: async () => {},
    };
    await hub.close();
    hub = make({ bus: counting, streamMaxMs: 60_000, pollIntervalMs: 60_000 });
    const ac = new AbortController();
    const res = (await hub.handle(req('GET', '/api/sessions/s1/events', { headers: { accept: 'text/event-stream' }, signal: ac.signal })))!;
    const reader = res.body!.getReader();
    const pending = reader.read();
    await vi.waitFor(() => expect(subs).toBe(1));
    await agentReport(0, [delta(1)]);
    const first = new TextDecoder().decode((await pending).value);
    expect(parseSse(first)[0]).toMatchObject({ id: '1', event: 'message.delta' });
    await vi.waitFor(() => expect(subs).toBe(1));
    ac.abort();
    await vi.waitFor(() => expect(subs).toBe(0));
    expect((await reader.read()).done).toBe(true);

    // cancelling the body (no request signal) releases it too
    const res2 = (await hub.handle(req('GET', '/api/sessions/s1/events?after=1', { headers: { accept: 'text/event-stream' } })))!;
    const r2 = res2.body!.getReader();
    void r2.read();
    await vi.waitFor(() => expect(subs).toBe(1));
    await r2.cancel();
    await vi.waitFor(() => expect(subs).toBe(0));
  });

  it('sends a comment heartbeat while idle', async () => {
    const router = createRouter('/uncage');
    registerBrowserRoutes(router, {
      store, bus, publicOrigin: 'https://site.test', getUser, tools: [], served: async () => ({ manifest: DEFAULT_MANIFEST, hash: await manifestHash(DEFAULT_MANIFEST) }), longPollMs: 50, streamMaxMs: 250, pollIntervalMs: 1000, heartbeatMs: 60, now: () => NOW, logger: silentLogger,
    });
    const r = req('GET', '/api/sessions/s1/events', { headers: { accept: 'text/event-stream' } });
    const m = router.match(r);
    if (!m.inBase || !m.handler) throw new Error('route not found');
    const res = await m.handler({ req: r, url: new URL(r.url), params: m.params });
    const frames = parseSse(await res.text());
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.every((f) => f.comment === 'ping')).toBe(true);
  });
});


describe('phase 5 browser routes', () => {
  const caps = (over: Record<string, unknown> = {}) => ({
    models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
    modelsAuthoritative: true,
    efforts: ['low', 'high'],
    ...over,
  });
  const setRuntimes = (machineId: string, runtimes: unknown[]) =>
    store.tx((t) => t.updateMachine(machineId, { runtimes: runtimes as never, runtimesReportedAt: AT }));

  it('settings rejects a model outside an authoritative list and appends updateSettings', async () => {
    await setRuntimes('m1', [{ id: 'claude', available: true, capabilities: caps() }]);
    const bad = await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'gpt' } } });
    expect([bad.status, bad.json.code]).toEqual([400, 'invalid_request']);
    const badEffort = await call('POST', '/api/sessions/s1/settings', { body: { settings: { effort: 'max' } } });
    expect(badEffort.status).toBe(400);
    expect(await commands()).toEqual([]);

    const ok = await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'opus', effort: 'high' } } });
    expect(ok.status).toBe(200);
    expect(ok.json.session).toMatchObject({ id: 's1', settings: { model: 'opus', effort: 'high' } });
    // null clears; other keys merge.
    const cleared = await call('POST', '/api/sessions/s1/settings', { body: { settings: { effort: null } } });
    expect(cleared.json.session?.settings).toEqual({ model: 'opus' });
    const cmds = await commands();
    expect(cmds.map((c) => [c.op, c.args])).toEqual([
      ['updateSettings', { sessionId: 's1', settings: { model: 'opus', effort: 'high' } }],
      ['updateSettings', { sessionId: 's1', settings: { model: 'opus' } }],
    ]);
    for (const c of cmds) expect(CommandArgsSchemas.updateSettings.safeParse(c.args).success).toBe(true);
    const updated = (await events('s1')).filter((e) => e.type === 'session.updated');
    expect(updated.map((e) => (e.payload as { session: unknown }).session)).toEqual([
      { id: 's1', settings: { model: 'opus', effort: 'high' } },
      { id: 's1', settings: { model: 'opus' } },
    ]);
    // The next run carries the merged settings.
    await call('POST', '/api/sessions/s1/runs', { body: { prompt: 'x', idempotencyKey: 'k1' } });
    const start = (await commands()).find((c) => c.op === 'startRun')!;
    expect((start.args as { settings: unknown }).settings).toEqual({ model: 'opus' });
  });

  it('merged settings stay bounded: values added request by request cannot grow past 16 KiB', async () => {
    const big = 'x'.repeat(9 * 1024);
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: big } } })).status).toBe(200);
    const over = await call('POST', '/api/sessions/s1/settings', { body: { settings: { effort: big } } });
    expect([over.status, over.json.code]).toEqual([413, 'invalid_request']);
    // Nothing of the refused request was stored or sent; clearing a key makes room again.
    expect(Object.keys((await store.tx((t) => t.getSession('s1')))!.settings)).toEqual(['model']);
    expect((await commands()).filter((c) => c.op === 'updateSettings')).toHaveLength(1);
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: null, effort: big } } })).status).toBe(200);
  });

  it('settings keys other than model and effort are dropped: never stored, never sent to the agent', async () => {
    const r = await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'opus', apiKey: 'sk-x', nested: { a: 1 } } } });
    expect(r.status).toBe(200);
    expect(r.json.session?.settings).toEqual({ model: 'opus' });
    expect((await store.tx((t) => t.getSession('s1')))!.settings).toEqual({ model: 'opus' });
    expect((await commands()).at(-1)!.args).toEqual({ sessionId: 's1', settings: { model: 'opus' } });
    // A key stored by an older hub is dropped at the next update too.
    await store.tx((t) => t.updateSession('s1', { settings: { model: 'opus', legacy: 'x' } }));
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { effort: 'high' } } })).json.session?.settings).toEqual({ model: 'opus', effort: 'high' });
  });

  it('settings are accepted without stored capabilities or with a non-authoritative list', async () => {
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'anything' } } })).status).toBe(200);
    await setRuntimes('m1', [{ id: 'claude', available: true, capabilities: caps({ modelsAuthoritative: false, efforts: [] }) }]);
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'custom', effort: 'max' } } })).status).toBe(200);
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 3 } } })).status).toBe(400);
    expect((await call('POST', '/api/sessions/s1/settings', { body: { settings: { model: 'x' } }, headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call('POST', '/api/sessions/nope/settings', { body: { settings: {} } })).status).toBe(404);
  });

  it('wait=1 returns an empty batch after ~1 s', async () => {
    await hub.close();
    hub = make({ longPollMs: 25_000 });
    const t0 = Date.now();
    const r = await call('GET', '/api/sessions/s1/events?after=0&wait=1');
    const took = Date.now() - t0;
    expect(r).toEqual({ status: 200, json: { events: [] } });
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3000);
    const t1 = Date.now();
    expect((await call('GET', '/api/sessions/s1/events?after=0&wait=0')).json.events).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(500);
    for (const q of ['wait=26', 'wait=-1', 'wait=x', 'wait=1.5']) {
      expect((await call('GET', `/api/sessions/s1/events?after=0&${q}`)).status, q).toBe(400);
    }
  });

  it('hello runtimes are stored and appear on GET /api/machines', async () => {
    const runtimes = [
      { id: 'claude', available: true, version: '2.1', outerSandbox: 'weak', capabilities: caps() },
      { id: 'codex', available: false, reason: 'not installed', hint: 'npm i -g @openai/codex' },
    ];
    const hello = (await hub.handle(
      new Request('https://site.test/uncage/agent/hello', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ protocol: { min: [1, 0], max: [1, 0] }, agentVersion: '1.0.0', name: 'laptop', os: 'linux', runtimes: [...runtimes, 'garbage', { id: 3 }] }),
      }),
    ))!;
    expect(hello.status).toBe(200);
    const r = await call('GET', '/api/machines');
    const m1 = (r.json.machines as Array<Record<string, unknown>>).find((m) => m.id === 'm1')!;
    expect(m1.runtimes).toEqual(runtimes);
    expect(m1.runtimesReportedAt).toBe(NOW.toISOString());
    // A machine whose agent never reported runtimes has none on the wire.
    const m2 = (r.json.machines as Array<Record<string, unknown>>).find((m) => m.id === 'm2')!;
    expect('runtimes' in m2).toBe(false);
  });

  it('site info returns the served manifest', async () => {
    const r = await call('GET', '/api/site');
    expect(r).toEqual({
      status: 200,
      json: { origin: 'https://site.test', manifest: { ...DEFAULT_MANIFEST, tools: [] }, manifestHash: await manifestHash({ ...DEFAULT_MANIFEST, tools: [] }) },
    });
    expect((await call('GET', '/api/site', { user: null })).status).toBe(401);
  });
});
