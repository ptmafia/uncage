import { DEFAULT_MANIFEST, PROTOCOL, manifestHash } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore } from './store/types.js';
import { insertMachineWithToken } from './test-helpers.js';

const AT = '2026-11-16T00:00:00.000Z';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const TOKEN = 'tok_m1';
const machine = {
  id: 'm1', userId: 'u1', name: 'old', os: 'old', agentVersion: '0.0.0',
  protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT,
};

let store: HubStore;
let bus: Bus;
let hub: Hub;
const make = (over: Partial<HubOptions> = {}) =>
  createHub({ publicUrl: 'https://site.test', getUser: async () => null, store, bus, now: () => NOW, ...over });

beforeEach(async () => {
  store = await pgliteHubStore({});
  bus = memoryBus();
  await insertMachineWithToken(store, TOKEN, machine);
  await store.tx((t) =>
    t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: AT }),
  );
  hub = make();
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

const call = async (method: string, path: string, body?: unknown, init: RequestInit = {}) => {
  const res = await hub.handle(
    new Request(`https://site.test/uncage${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }),
  );
  return { status: res!.status, json: (await res!.json()) as Record<string, unknown> };
};

const helloBody = (protocol = PROTOCOL) => ({ protocol, agentVersion: '1.2.3', name: 'laptop', os: 'linux', runtimes: [{ id: 'claude' }] });
const ev = (seq: number) => ({ seq, at: AT, kind: 'event', sessionId: 's1', type: 'message.delta', payload: { messageId: 'x', chunkIndex: seq, text: `t${seq}` } });

describe('POST /agent/hello', () => {
  it('hello negotiates or refuses with both ranges', async () => {
    await store.tx(async (t) => {
      await t.appendCommand('m1', { id: 'c1', op: 'createSession', args: {}, at: AT });
      await t.advanceReportCursor('m1', 0, 7);
    });
    const ok = await call('POST', '/agent/hello', helloBody({ min: [1, 0], max: [1, 5] }));
    const manifest = { version: DEFAULT_MANIFEST.version, hash: await manifestHash(DEFAULT_MANIFEST) };
    expect(ok).toEqual({ status: 200, json: { protocol: [1, 0], reportCursor: 7, commandCursorHint: 1, manifest } });
    const m = await store.tx((t) => t.getMachine('m1'));
    expect(m).toMatchObject({ name: 'laptop', os: 'linux', agentVersion: '1.2.3', protocol: [1, 0], lastSeenAt: NOW.toISOString() });

    const agent = { min: [2, 0], max: [2, 3] };
    const no = await call('POST', '/agent/hello', helloBody(agent as never));
    expect(no).toEqual({
      status: 409,
      json: { code: 'incompatible_protocol', message: expect.any(String), details: { hub: PROTOCOL, agent } },
    });
  });

  it('rejects a malformed hello body with 400', async () => {
    for (const body of ['{not json', { protocol: { min: [1], max: [1, 0] }, agentVersion: 'x', name: 'n', os: 'o', runtimes: [] }, { ...helloBody(), name: 5 }]) {
      const r = await call('POST', '/agent/hello', body);
      expect(r.status).toBe(400);
      expect(r.json.code).toBe('invalid_request');
    }
  });
});

describe('POST /agent/hello limits', () => {
  it('keeps at most 256 characters of agentVersion and 128 of name and os', async () => {
    const r = await call('POST', '/agent/hello', { ...helloBody(), name: 'n'.repeat(1000), os: 'o'.repeat(257), agentVersion: 'v'.repeat(300) });
    expect(r.status).toBe(200);
    const m = await store.tx((t) => t.getMachine('m1'));
    expect([m!.name.length, m!.os.length, m!.agentVersion.length]).toEqual([128, 128, 256]);
  });

  it('stores runtime text fields without control or bidi characters, at most 256 characters', async () => {
    const r = await call('POST', '/agent/hello', {
      ...helloBody(),
      runtimes: [
        {
          id: 'claude',
          available: false,
          displayName: 'Cla\u202Eude\u0007 Code',
          version: '2.1\n',
          reason: 'x'.repeat(10 * 1024),
          hint: '\u2066run\u2069 npm i\u0000',
        },
      ],
    });
    expect(r.status).toBe(200);
    const rt = (await store.tx((t) => t.getMachine('m1')))!.runtimes![0]!;
    expect(rt.displayName).toBe('Claude Code');
    expect(rt.version).toBe('2.1');
    expect(rt.reason).toBe('x'.repeat(256));
    expect(rt.hint).toBe('run npm i');
  });

  it('refuses a body over 64 KiB with 413', async () => {
    const r = await call('POST', '/agent/hello', { ...helloBody(), runtimes: [{ blob: 'x'.repeat(64 * 1024) }] });
    expect(r.status).toBe(413);
    expect(r.json.code).toBe('invalid_request');
  });
});

describe('GET /agent/commands', () => {
  it('returns commands after the cursor without waiting', async () => {
    await store.tx(async (t) => {
      await t.appendCommand('m1', { id: 'c1', op: 'createSession', args: { sessionId: 's1' }, at: AT });
      await t.appendCommand('m1', { id: 'c2', op: 'cancelRun', args: { runId: 'r1' }, at: AT });
    });
    const r = await call('GET', '/agent/commands?after=1');
    expect(r).toEqual({ status: 200, json: { commands: [{ seq: 2, id: 'c2', op: 'cancelRun', args: { runId: 'r1' }, at: AT }] } });
  });

  it('a startRun whose run left queued is delivered stale', async () => {
    await store.tx(async (t) => {
      await t.insertRun({ id: 'r1', sessionId: 's1', state: 'queued', createdAt: AT, tools: [] });
      await t.insertRun({ id: 'r2', sessionId: 's1', state: 'cancelled', createdAt: AT, endedAt: AT, tools: [] });
      await t.appendCommand('m1', { id: 'c1', op: 'startRun', args: { sessionId: 's1', runId: 'r1' }, at: AT });
      await t.appendCommand('m1', { id: 'c2', op: 'startRun', args: { sessionId: 's1', runId: 'r2' }, at: AT });
      await t.appendCommand('m1', { id: 'c3', op: 'cancelRun', args: { runId: 'r2' }, at: AT });
      await t.appendCommand('m1', { id: 'c4', op: 'startRun', args: { sessionId: 's1', runId: 'r404' }, at: AT });
    });
    const r = await call('GET', '/agent/commands?after=0');
    expect(r.status).toBe(200);
    expect((r.json.commands as Array<Record<string, unknown>>).map((c) => [c.id, c.stale])).toEqual([
      ['c1', undefined],
      ['c2', true],
      ['c3', undefined],
      ['c4', undefined],
    ]);
    // computed when the command is read, from the run's state at that moment
    await store.tx((t) => t.transitionRun('r1', ['queued'], 'running', AT));
    const again = await call('GET', '/agent/commands?after=0');
    expect((again.json.commands as Array<Record<string, unknown>>).filter((c) => c.stale).map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('commands long-poll returns as soon as a command is appended', async () => {
    await hub.close();
    hub = make({ longPollMs: 5000, pollIntervalMs: 5000 });
    const started = Date.now();
    const pending = call('GET', '/agent/commands?after=0');
    setTimeout(() => {
      void (async () => {
        const c = await store.tx((t) => t.appendCommand('m1', { id: 'c1', op: 'cancelRun', args: { runId: 'r1' }, at: AT }));
        await bus.notify({ kind: 'machine', id: 'm1' }, c.seq);
      })();
    }, 50);
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(500);
    expect((r.json.commands as unknown[]).length).toBe(1);
  });

  it('ends empty at longPollMs and on abort', async () => {
    await hub.close();
    hub = make({ longPollMs: 80, pollIntervalMs: 20 });
    expect(await call('GET', '/agent/commands?after=0')).toEqual({ status: 200, json: { commands: [] } });

    hub = make({ longPollMs: 10_000, pollIntervalMs: 10_000 });
    const ac = new AbortController();
    const started = Date.now();
    const p = call('GET', '/agent/commands?after=0', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    expect((await p).json).toEqual({ commands: [] });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a missing, negative or non-integer after with 400', async () => {
    for (const q of ['', '?after=', '?after=-1', '?after=1.5', '?after=abc', '?after=1e3', '?after=99999999999999999999']) {
      const r = await call('GET', `/agent/commands${q}`);
      expect(r.status, q).toBe(400);
      expect(r.json.code).toBe('invalid_request');
    }
  });

  it('touches lastSeenAt', async () => {
    await hub.close();
    hub = make({ longPollMs: 1 });
    await call('GET', '/agent/commands?after=0');
    expect((await store.tx((t) => t.getMachine('m1')))!.lastSeenAt).toBe(NOW.toISOString());
  });
});

describe('POST /agent/reports', () => {
  it('applies a batch once, answers the cursor, and publishes hints after commit', async () => {
    const seen: Array<{ seq: number; committed: number }> = [];
    bus.subscribe({ kind: 'session', id: 's1' }, (seq) => {
      // the hint must arrive after commit: a fresh transaction can already read the event
      void store.tx((t) => t.readEvents('s1', 0, 100)).then((ev) => seen.push({ seq, committed: ev.length }));
    });
    expect(await call('POST', '/agent/reports', { from: 0, reports: [ev(1), ev(2), ev(3)] })).toEqual({
      status: 200, json: { cursor: 3, skipped: 0 },
    });
    expect(await call('POST', '/agent/reports', { from: 0, reports: [ev(1), ev(2), ev(3), ev(4)] })).toEqual({
      status: 200, json: { cursor: 4, skipped: 0 },
    });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([{ seq: 3, committed: 3 }, { seq: 4, committed: 4 }]);
    expect((await store.tx((t) => t.readEvents('s1', 0, 100))).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect((await store.tx((t) => t.getMachine('m1')))!.lastSeenAt).toBe(NOW.toISOString());
  });

  it('a gap is refused with the current cursor', async () => {
    await call('POST', '/agent/reports', { from: 0, reports: [ev(1), ev(2)] });
    const r = await call('POST', '/agent/reports', { from: 5, reports: [ev(6)] });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: 'invalid_request', details: { cursor: 2 } });
  });

  it('counts skipped reports and refuses unroutable ones with 400', async () => {
    const ok = await call('POST', '/agent/reports', { from: 0, reports: [ev(1), { seq: 2, at: AT, kind: 'newKind' }] });
    expect(ok).toEqual({ status: 200, json: { cursor: 2, skipped: 1 } });
    for (const body of [
      '{oops',
      { reports: [] },
      { from: -1, reports: [] },
      { from: 2, reports: {} },
      { from: 2, reports: [{ at: AT, kind: 'event' }] },
      { from: 2, reports: [{ seq: 0, at: AT, kind: 'event' }] },
      { from: 2, reports: [{ seq: 3.5, at: AT, kind: 'event' }] },
      { from: 2, reports: ['x'] },
    ]) {
      const r = await call('POST', '/agent/reports', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.code).toBe('invalid_request');
    }
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(2);
  });

  it('a failing hint publish is logged and does not fail the request', async () => {
    const warn = vi.fn();
    const broken: Bus = { ...memoryBus(), notify: async () => { throw new Error('bus down'); } };
    await hub.close();
    hub = make({ bus: broken, logger: { warn } });
    expect(await call('POST', '/agent/reports', { from: 0, reports: [ev(1)] })).toEqual({ status: 200, json: { cursor: 1, skipped: 0 } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/hint/i), expect.anything());
  });

  it('skipped reports are logged through the logger option', async () => {
    const warn = vi.fn();
    await hub.close();
    hub = make({ logger: { warn } });
    await call('POST', '/agent/reports', { from: 0, reports: [{ seq: 1, at: AT, kind: 'newKind' }] });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/skip/i), expect.objectContaining({ seq: 1 }));
  });
});

describe('presence', () => {
  it('is touched even when the request is refused', async () => {
    const seen = async () => (await store.tx((t) => t.getMachine('m1')))!.lastSeenAt;
    const cases: Array<[string, string, unknown, number]> = [
      ['POST', '/agent/hello', helloBody({ min: [9, 0], max: [9, 0] } as never), 409],
      ['POST', '/agent/hello', { nope: true }, 400],
      ['GET', '/agent/commands?after=-1', undefined, 400],
      ['POST', '/agent/reports', { from: 9, reports: [] }, 409],
      ['POST', '/agent/reports', '{bad', 400],
    ];
    for (const [i, [method, path, body, status]] of cases.entries()) {
      const at = new Date(NOW.getTime() + i * 60_000);
      await hub.close();
      hub = make({ now: () => at });
      expect((await call(method, path, body)).status).toBe(status);
      expect(await seen()).toBe(at.toISOString());
    }
  });
});

describe('POST /agent/reports limits', () => {
  it('refuses more than 1000 reports with 413', async () => {
    const r = await call('POST', '/agent/reports', { from: 0, reports: Array.from({ length: 1001 }, (_, i) => ev(i + 1)) });
    expect(r.status).toBe(413);
    expect(r.json.code).toBe('invalid_request');
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(0);
    const ok = await call('POST', '/agent/reports', { from: 0, reports: Array.from({ length: 1000 }, (_, i) => ev(i + 1)) });
    expect(ok.json).toEqual({ cursor: 1000, skipped: 0 });
  });

  it('refuses a body over 4 MiB with 413, by Content-Length and by bytes read', async () => {
    const big = JSON.stringify({ from: 0, reports: [{ ...ev(1), payload: { messageId: 'x', chunkIndex: 1, text: 'a'.repeat(4 * 1024 * 1024) } }] });
    const byLength = await call('POST', '/agent/reports', big);
    expect(byLength.status).toBe(413);
    expect(byLength.json.code).toBe('invalid_request');

    // A declared Content-Length over the limit is refused before the (small) body is read.
    const declared = await call('POST', '/agent/reports', { from: 0, reports: [ev(1)] }, {
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'content-length': String(4 * 1024 * 1024 + 1) },
    });
    expect(declared.status).toBe(413);
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(0);

    // A streamed body carries no Content-Length: the limit must hold on the bytes actually read.
    const bytes = new TextEncoder().encode(big);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 64 * 1024) c.enqueue(bytes.slice(i, i + 64 * 1024));
        c.close();
      },
    });
    const req = new Request('https://site.test/uncage/agent/reports', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(req.headers.get('content-length')).toBeNull();
    const res = (await hub.handle(req))!;
    expect(res.status).toBe(413);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');

    // Just under the limit is accepted.
    const fits = JSON.stringify({ from: 0, reports: [{ ...ev(1), payload: { messageId: 'x', chunkIndex: 1, text: 'a'.repeat(4 * 1024 * 1024 - 300) } }] });
    expect(new TextEncoder().encode(fits).length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect((await call('POST', '/agent/reports', fits)).json).toEqual({ cursor: 1, skipped: 0 });
  });
});

describe('machine auth', () => {
  it('revoked machine gets 401', async () => {
    expect((await call('POST', '/agent/hello', helloBody())).status).toBe(200);
    await store.tx((t) => t.updateMachine('m1', { revokedAt: NOW.toISOString() }));
    for (const [method, path, body] of [
      ['POST', '/agent/hello', helloBody()],
      ['GET', '/agent/commands?after=0', undefined],
      ['POST', '/agent/reports', { from: 0, reports: [ev(1)] }],
    ] as const) {
      const r = await call(method, path, body);
      expect(r.status).toBe(401);
      // Ledger X10: only a revoked machine is told `machine_revoked` (the agent then drops the site).
      expect(r.json.code).toBe('machine_revoked');
    }
    expect(await store.tx((t) => t.getReportCursor('m1'))).toBe(0);
  });
});
