import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub, hashToken, type Hub, type HubStore } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';
import { SPILL_PREVIEW_BYTES, type HubEvent, type RunContext, type RunInput, type Runtime, type RuntimeEvent, type SpilledField } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgent } from './agent.js';
import { readAudit } from './audit.js';
import { unrestrictedGrantGuard, type GrantGuard } from './grants.js';
import { siteDir, siteKey } from './paths.js';
import { defaultRunEnvironment } from './runtime/environment.js';
import { RuntimeRegistry } from './runtime/registry.js';
import { scriptedRuntime, TEST_CAPABILITIES } from './runtime/test-support.js';
import { SiteLink } from './site-link.js';
import { SiteState } from './state.js';

const PUBLIC = 'https://site.test';
const HUB_URL = `${PUBLIC}/uncage`;
const TOKEN = 'machine-token-1';

type TestHub = {
  hub: Hub;
  store: HubStore;
  fetch: typeof fetch;
  /** Requests the agent made, as `METHOD path`. */
  calls: string[];
  /** Makes report POSTs fail like a network error. */
  failPosts: boolean;
  /** Answers report POSTs with this HTTP status instead of passing them to the hub. */
  postStatus?: number;
  /** Rewrites the hello body before the hub sees it. */
  helloBody?: (b: Record<string, unknown>) => Record<string, unknown>;
  /** Rewrites a reports body before the hub sees it (return it unchanged to pass it through). */
  reportsBody?: (b: Record<string, unknown>) => Record<string, unknown>;
  /** Answers every `/agent/files` request with this status (an older hub: 404). */
  filesStatus?: number;
  /** Makes every `/agent/files` request fail like a network error. */
  filesNetwork?: boolean;
  /** With `filesStatus` / `filesNetwork`: fail only this many file requests, then pass them through. */
  filesFailLeft?: number;
  /** Makes chunk uploads fail like a network error. */
  failChunks: boolean;
  /** HTTP status of every reports POST the hub answered. */
  reportStatuses: number[];
  api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>>;
  events(sessionId: string): Promise<HubEvent[]>;
  close(): Promise<void>;
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

async function startHub(o: { maxFileBytes?: number } = {}): Promise<TestHub> {
  const store = await pgliteHubStore({});
  const hub = createHub({
    publicUrl: PUBLIC,
    store,
    ...(o.maxFileBytes !== undefined && { maxFileBytes: o.maxFileBytes }),
    getUser: async (req) => (req.headers.get('x-user') ? { id: req.headers.get('x-user')! } : null),
    longPollMs: 200,
  });
  const now = new Date().toISOString();
  const tokenHash = await hashToken(TOKEN);
  await store.tx((t) =>
    t.insertMachine({
      id: 'm1',
      userId: 'u1',
      tokenHash,
      name: 'box',
      os: 'linux',
      agentVersion: '1.0.0',
      protocol: [1, 0],
      createdAt: now,
      lastSeenAt: now,
    }),
  );
  const th: TestHub = {
    hub,
    store,
    calls: [],
    reportStatuses: [],
    failPosts: false,
    failChunks: false,
    fetch: async (input, init) => {
      let req = new Request(input, init);
      const path = new URL(req.url).pathname;
      th.calls.push(`${req.method} ${path}`);
      if (th.failPosts && path.endsWith('/agent/reports')) throw new TypeError('fetch failed');
      if ((th.filesStatus || th.filesNetwork) && path.includes('/agent/files') && (th.filesFailLeft ?? 1) > 0) {
        if (th.filesFailLeft !== undefined) th.filesFailLeft--;
        if (th.filesNetwork) throw new TypeError('fetch failed');
        return new Response('no', { status: th.filesStatus! });
      }
      if (th.failChunks && path.includes('/chunks/')) throw new TypeError('fetch failed');
      if (th.postStatus && path.endsWith('/agent/reports')) {
        return Response.json({ code: 'internal', message: 'boom' }, { status: th.postStatus });
      }
      if (th.helloBody && path.endsWith('/agent/hello')) {
        const body = th.helloBody((await req.json()) as Record<string, unknown>);
        req = new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(body), signal: req.signal });
      }
      if (th.reportsBody && path.endsWith('/agent/reports')) {
        const body = th.reportsBody((await req.json()) as Record<string, unknown>);
        req = new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(body), signal: req.signal });
      }
      const res = (await hub.handle(req)) ?? new Response('not found', { status: 404 });
      if (path.endsWith('/agent/reports')) th.reportStatuses.push(res.status);
      return res;
    },
    async api(method, path, body) {
      const res = await hub.handle(
        new Request(`${HUB_URL}/api${path}`, {
          method,
          headers: { 'x-user': 'u1', ...(body !== undefined && { 'content-type': 'application/json' }) },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      );
      if (!res || res.status >= 300) throw new Error(`${method} ${path}: ${res?.status} ${await res?.text()}`);
      return (await res.json()) as Record<string, unknown>;
    },
    events: (sessionId) => store.tx((t) => t.readEvents(sessionId, 0, 1000)),
    async close() {
      await hub.close();
      await store.close();
    },
  };
  closers.push(() => th.close());
  return th;
}

type Script = (input: RunInput, ctx: RunContext) => AsyncIterable<RuntimeEvent>;

function scripted(script: Script): Runtime & { calls: number } {
  const rt = Object.assign(
    scriptedRuntime('fake', (input, ctx) => {
      rt.calls++;
      return script(input, ctx);
    }),
    { calls: 0 },
  );
  return rt;
}

async function* chatty(): AsyncIterable<RuntimeEvent> {
  yield { type: 'message.started', messageId: 'm' };
  for (let i = 0; i < 3; i++) yield { type: 'message.delta', messageId: 'm', text: `t${i}` };
  yield { type: 'message.completed', messageId: 'm', text: 't0t1t2' };
  yield { type: 'run.ended', outcome: 'completed' };
}

async function* blocking(_input: RunInput, ctx: RunContext): AsyncIterable<RuntimeEvent> {
  yield { type: 'message.started', messageId: 'm' };
  await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
}

async function newHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'uncage-link-'));
}

async function registryOf(rt: Runtime): Promise<RuntimeRegistry> {
  const registry = new RuntimeRegistry([{ id: rt.meta.id, load: async () => rt }]);
  await registry.load();
  return registry;
}

function link(
  th: TestHub,
  home: string,
  registry: RuntimeRegistry,
  o: { guard?: GrantGuard; backoff?: { minMs: number; maxMs: number }; spillRetry?: { maxAttempts: number } } = {},
): SiteLink {
  const l = new SiteLink({
    site: { hubUrl: HUB_URL, token: TOKEN, transport: 'http' },
    home,
    registry,
    guard: o.guard ?? unrestrictedGrantGuard(),
    hello: { agentVersion: '1.0.0-test', name: 'box', os: 'linux' },
    logger: process.env.DEBUG_LINK
      ? { debug: console.log, info: console.log, warn: console.log, error: console.log }
      : { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    fetch: th.fetch,
    backoff: o.backoff ?? { minMs: 10, maxMs: 50 },
    ...(o.spillRetry && { spillRetry: o.spillRetry }),
    flushDelayMs: 5,
  });
  closers.push(() => l.stop());
  return l;
}

const poll = { timeout: 4000, interval: 20 };

async function readySession(th: TestHub): Promise<string> {
  const { session } = (await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' })) as { session: { id: string } };
  await expect
    .poll(async () => (await th.store.tx((t) => t.getSession(session.id)))?.status, poll)
    .toBe('ready');
  return session.id;
}

async function startRun(th: TestHub, sessionId: string, key = 'k1'): Promise<string> {
  const { run } = (await th.api('POST', `/sessions/${sessionId}/runs`, { prompt: 'hello', idempotencyKey: key })) as {
    run: { id: string };
  };
  return run.id;
}

const runState = (th: TestHub, runId: string) => async () => (await th.store.tx((t) => t.getRun(runId)))?.state;

describe('SiteLink', () => {
  it('golden path: session ready, run completed, events in order', async () => {
    const th = await startHub();
    const rt = scripted(chatty);
    const l = link(th, await newHome(), await registryOf(rt));
    await l.start();
    const sessionId = await readySession(th);
    expect(l.status()).toMatchObject({ site: siteKey(HUB_URL), hubUrl: HUB_URL, state: 'online', transport: 'http' });
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
    const events = await th.events(sessionId);
    expect(events.map((e) => e.type)).toEqual([
      'session.created',
      'session.updated',
      'run.queued',
      'run.started',
      'message.started',
      'message.delta',
      'message.delta',
      'message.delta',
      'message.completed',
      'run.completed',
    ]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter((e) => e.type === 'message.delta').map((e) => (e.payload as { text: string }).text)).toEqual([
      't0',
      't1',
      't2',
    ]);
    await expect.poll(() => l.status().outbox.count, poll).toBe(0);
    // The run leaves the host once its state write (fsynced) is done, just after its terminal event.
    await expect.poll(() => l.status().activeRuns, poll).toBe(0);
    await l.stop();
    expect(l.status().state).toBe('stopped');
  });

  it('restart after a crash reports run.incomplete and does not re-run', async () => {
    const th = await startHub();
    const home = await newHome();
    const rt = scripted(blocking);
    const registry = await registryOf(rt);
    const l1 = link(th, home, registry);
    await l1.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('running');
    // `running` is the run.started report, sent before the environment is prepared: wait until the
    // runtime really has the run, else the crash lands before it and there is nothing to not re-run.
    await expect.poll(() => rt.calls, poll).toBe(1);
    await l1.abandon();

    // The cursor goes back (as after a hub log reset): the startRun is delivered again.
    const state = await SiteState.open(siteDir(home, siteKey(HUB_URL)));
    await state.resetCursor(0);

    const l2 = link(th, home, registry);
    await l2.start();
    await expect.poll(runState(th, runId), poll).toBe('incomplete');
    const incomplete = (await th.events(sessionId)).filter((e) => e.type === 'run.incomplete');
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]!.payload).toMatchObject({ runId, reason: 'agent_restarted', droppedReports: 0 });
    // The redelivered startRun has been handled (skipped as already processed): the cursor is past it again.
    await expect.poll(async () => (await SiteState.open(siteDir(home, siteKey(HUB_URL)))).commandCursor, poll).toBe(2);
    expect(rt.calls).toBe(1);
    expect(l2.status().activeRuns).toBe(0);
  });

  it('start sweeps run scratch dirs left by a crash', async () => {
    const th = await startHub();
    const home = await newHome();
    const runs = join(siteDir(home, siteKey(HUB_URL)), 'runs');
    await mkdir(join(runs, 'left-by-crash', 'nested'), { recursive: true });
    await writeFile(join(runs, 'left-by-crash', 'nested', 'f.txt'), 'x');
    const rt = scripted(chatty);
    const l = link(th, home, await registryOf(rt));
    await l.start({ sweepRuns: true });
    expect(existsSync(join(runs, 'left-by-crash'))).toBe(false);
    // Runs still work afterwards (the environment makes the runs dir again).
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
  });

  it('start without sweepRuns leaves run dirs alone (another agent may own them)', async () => {
    const th = await startHub();
    const home = await newHome();
    const runs = join(siteDir(home, siteKey(HUB_URL)), 'runs');
    await mkdir(join(runs, 'someone-elses'), { recursive: true });
    const l = link(th, home, await registryOf(scripted(chatty)));
    await l.start();
    expect(existsSync(join(runs, 'someone-elses'))).toBe(true);
  });

  it('reports queued while the hub is down are delivered after restart', async () => {
    const th = await startHub();
    const home = await newHome();
    const rt = scripted(chatty);
    const registry = await registryOf(rt);
    const l1 = link(th, home, registry);
    await l1.start();
    const sessionId = await readySession(th);
    th.failPosts = true;
    const runId = await startRun(th, sessionId);
    await expect.poll(() => rt.calls, poll).toBe(1);
    // run.started + 5 runtime events + run.completed, none delivered
    await expect.poll(() => l1.status().outbox.count, poll).toBe(7);
    await expect.poll(() => l1.status().lastError, poll).toBeTypeOf('string');
    await l1.stop();
    expect(await runState(th, runId)()).toBe('queued');

    th.failPosts = false;
    const l2 = link(th, home, registry);
    await l2.start();
    await expect.poll(runState(th, runId), poll).toBe('completed');
    const types = (await th.events(sessionId)).map((e) => e.type);
    expect(types).toEqual([
      'session.created',
      'session.updated',
      'run.queued',
      'run.started',
      'message.started',
      'message.delta',
      'message.delta',
      'message.delta',
      'message.completed',
      'run.completed',
    ]);
    expect(rt.calls).toBe(1);
  });

  it('a hub that answers hello but fails every post is backed off', async () => {
    const th = await startHub();
    th.postStatus = 500;
    const l = link(th, await newHome(), await registryOf(scripted(chatty)), { backoff: { minMs: 50, maxMs: 400 } });
    // Pin the full-jitter sample so the test measures backoff growth on every run.
    const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      await l.start();
      await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' });
      await new Promise((r) => setTimeout(r, 2000));
      const hellos = th.calls.filter((c) => c.endsWith('/agent/hello')).length;
      // Without backoff growth this is ~60 (one hello per failed post every ~30 ms).
      expect(hellos).toBeGreaterThan(1);
      expect(hellos).toBeLessThanOrEqual(20);
      expect(l.status().outbox.count).toBe(1);
    } finally {
      await l.stop();
      jitter.mockRestore();
    }
  });

  it('stop() lets an in-flight startRun settle, then ends it; nothing runs after stop', async () => {
    const th = await startHub();
    let slow = false;
    let checking!: () => void;
    const checked = new Promise<void>((r) => (checking = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const guard: GrantGuard = {
      async check(_site, a) {
        if (slow && a.kind === 'command' && a.op === 'startRun') {
          checking();
          await gate;
        }
        return { allow: true, grantRef: null };
      },
    };
    const rt = scripted(blocking);
    const l = link(th, await newHome(), await registryOf(rt), { guard });
    await l.start();
    const sessionId = await readySession(th);
    slow = true;
    const runId = await startRun(th, sessionId);
    await checked;
    const stopping = l.stop();
    await new Promise((r) => setTimeout(r, 50));
    release();
    await stopping;
    const calls = rt.calls;
    expect(l.status().activeRuns).toBe(0);
    await expect.poll(runState(th, runId), poll).toBe('incomplete');
    const incomplete = (await th.events(sessionId)).find((e) => e.type === 'run.incomplete');
    expect(incomplete?.payload).toMatchObject({ runId, reason: 'agent_stopped' });
    await new Promise((r) => setTimeout(r, 200));
    expect(rt.calls).toBe(calls);
  });

  it('unauthorized stops the link', async () => {
    const th = await startHub();
    const home = await newHome();
    const l = link(th, home, await registryOf(scripted(chatty)));
    await l.start();
    await expect.poll(() => l.status().state, poll).toBe('online');
    await th.store.tx((t) => t.updateMachine('m1', { revokedAt: new Date().toISOString() }));
    await expect.poll(() => l.status().state, { timeout: 2000, interval: 20 }).toBe('revoked');
    const n = th.calls.length;
    await new Promise((r) => setTimeout(r, 1000));
    expect(th.calls.length).toBe(n);
    const audit = await readAudit(join(siteDir(home, siteKey(HUB_URL)), 'audit.jsonl'));
    expect(audit.map((e) => e.action)).toContain('site.revoked');
  });

  it('a revoke command stops the link', async () => {
    const th = await startHub();
    const home = await newHome();
    const l = link(th, home, await registryOf(scripted(chatty)));
    await l.start();
    await expect.poll(() => l.status().state, poll).toBe('online');
    await th.store.tx((t) => t.appendCommand('m1', { id: 'revoke:1', op: 'revoke', args: {}, at: new Date().toISOString() }));
    await expect.poll(() => l.status().state, poll).toBe('revoked');
    // The state turns `revoked` first; `site.revoked` is audited once the runs are stopped.
    const audit = join(siteDir(home, siteKey(HUB_URL)), 'audit.jsonl');
    await expect.poll(async () => (await readAudit(audit)).map((e) => e.action), poll).toEqual(['command.revoke', 'site.revoked']);
  });

  it('incompatible stops the link', async () => {
    const th = await startHub();
    th.helloBody = (b) => ({ ...b, protocol: { min: [9, 0], max: [9, 0] } });
    const l = link(th, await newHome(), await registryOf(scripted(chatty)));
    await l.start();
    await expect.poll(() => l.status().state, poll).toBe('incompatible');
    const n = th.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(th.calls.length).toBe(n);
    expect(l.status().lastError).toContain('incompatible');
  });

  it('a hub that lost its command log resets the cursor', async () => {
    const th = await startHub();
    const home = await newHome();
    const state = await SiteState.open(siteDir(home, siteKey(HUB_URL)));
    await state.commit({ seq: 50, id: 'old-command' });
    // The hub's command log starts again at seq 1 (already there before the agent says hello, so the
    // hint is 1); the agent must not skip it.
    const { session } = (await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' })) as { session: { id: string } };
    const l = link(th, home, await registryOf(scripted(chatty)));
    await l.start();
    await expect.poll(async () => (await th.store.tx((t) => t.getSession(session.id)))?.status, poll).toBe('ready');
    // Later commands still flow.
    const runId = await startRun(th, session.id);
    await expect.poll(runState(th, runId), poll).toBe('completed');
  });
});

describe('SiteLink: final review fixes', () => {
  it('an agent that lost its state never re-runs startRuns already in the hub log', async () => {
    const th = await startHub();
    const at = new Date().toISOString();
    const startArgs = (runId: string) => ({ sessionId: 's1', runId, prompt: 'p', permission: 'write', tools: [], runtime: 'fake', settings: {} });
    await th.store.tx(async (t) => {
      await t.insertSession({ id: 's1', userId: 'u1', machineId: 'm1', runtime: 'fake', status: 'ready', settings: {}, lastSeq: 0, createdAt: at });
      await t.insertRun({ id: 'r-done', sessionId: 's1', state: 'completed', createdAt: at, tools: [] });
      await t.insertRun({ id: 'r-queued', sessionId: 's1', state: 'queued', createdAt: at, tools: [] });
      await t.appendCommand('m1', { id: 'cs', op: 'createSession', args: { sessionId: 's1', runtime: 'fake' }, at });
      await t.appendCommand('m1', { id: 'run:r-done', op: 'startRun', args: startArgs('r-done'), at });
      await t.appendCommand('m1', { id: 'run:r-queued', op: 'startRun', args: startArgs('r-queued'), at });
      // The hub has this machine's reports: it ran before.
      await t.advanceReportCursor('m1', 0, 4);
    });
    const rt = scripted(chatty);
    const home = await newHome(); // empty state: lost
    const l = link(th, home, await registryOf(rt));
    await l.start();
    await expect.poll(runState(th, 'r-queued'), poll).toBe('failed');
    expect(await runState(th, 'r-done')()).toBe('completed');
    expect(rt.calls).toBe(0);
    const failed = (await th.events('s1')).find((e) => e.type === 'run.failed');
    expect(failed?.payload).toMatchObject({ runId: 'r-queued', error: { code: 'invalid_request' } });
    // Commands after the floor still run.
    const runId = await startRun(th, 's1');
    await expect.poll(runState(th, runId), poll).toBe('completed');
    expect(rt.calls).toBe(1);
    const state = await SiteState.open(siteDir(home, siteKey(HUB_URL)));
    // the floor cleared once a command past it was committed
    expect(state.replayFloor).toBe(0);
  });

  /** A run that reports one tool output of `size()` bytes. */
  const bigOutput = (size: () => number) =>
    scripted(async function* () {
      yield { type: 'tool.started', toolId: 't1', name: 'Bash', kind: 'shell' };
      yield { type: 'tool.completed', toolId: 't1', output: 'o'.repeat(size()) };
      yield { type: 'run.ended', outcome: 'completed' };
    });
  const spilledOf = (e: HubEvent | undefined) => (e?.payload as { spilled?: SpilledField[] } | undefined)?.spilled;
  const download = async (th: TestHub, fileId: string) => {
    const res = await th.hub.handle(new Request(`${HUB_URL}/api/files/${fileId}`, { headers: { 'x-user': 'u1' } }));
    expect(res?.status).toBe(200);
    return res!.text();
  };

  it('a 3 MiB tool output is spilled, uploaded in 3 chunks and the event keeps a preview', async () => {
    const th = await startHub();
    const size = 3 * 1024 * 1024;
    // Every report batch that names a file is sent only after that file's `complete` (checked when
    // the batch arrives, against the requests made so far).
    const notReady: string[] = [];
    th.reportsBody = (b) => {
      for (const r of (b.reports as Array<{ payload?: { spilled?: SpilledField[] } }>) ?? []) {
        for (const sp of r.payload?.spilled ?? []) {
          if (!th.calls.includes(`POST /uncage/agent/files/${sp.file.fileId}/complete`)) notReady.push(sp.file.fileId);
        }
      }
      return b;
    };
    const home = await newHome();
    const l = link(th, home, await registryOf(bigOutput(() => size)));
    await l.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
    const done = (await th.events(sessionId)).find((e) => e.type === 'tool.completed');
    const payload = done!.payload as { output: string; spilled: SpilledField[] };
    expect(payload.output).toBe('o'.repeat(SPILL_PREVIEW_BYTES));
    expect(payload.spilled).toEqual([
      { field: 'output', file: { fileId: expect.any(String), name: 'tool.completed.output.txt', mediaType: 'text/plain', bytes: size } },
    ]);
    const fileId = payload.spilled[0]!.file.fileId;
    const chunks = th.calls.filter((c) => c.startsWith(`PUT /uncage/agent/files/${fileId}/chunks/`));
    expect(chunks).toEqual([0, 1, 2].map((i) => `PUT /uncage/agent/files/${fileId}/chunks/${i}`));
    expect(th.calls.filter((c) => c === 'POST /uncage/agent/files' || c === `POST /uncage/agent/files/${fileId}/complete`)).toHaveLength(2);
    expect(await download(th, fileId)).toBe('o'.repeat(size));
    expect(notReady).toEqual([]);
    expect((await th.store.tx((t) => t.getFile(fileId)))?.runId).toBe(runId);
    await expect.poll(() => readdir(join(siteDir(home, siteKey(HUB_URL)), 'spool')), poll).toEqual([]);
  });

  it('spool upload resumes after restart', async () => {
    const th = await startHub();
    th.failChunks = true;
    const home = await newHome();
    const spool = join(siteDir(home, siteKey(HUB_URL)), 'spool');
    const rt = bigOutput(() => 400 * 1024);
    const registry = await registryOf(rt);
    const l1 = link(th, home, registry, { spillRetry: { maxAttempts: 1000 } });
    await l1.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(async () => (await readdir(spool)).length, poll).toBe(2);
    await expect.poll(() => l1.status().lastError, poll).toBeTypeOf('string');
    // The report naming the file (and every later one) waits for the upload.
    expect(await runState(th, runId)()).toBe('running');
    expect((await th.events(sessionId)).some((e) => e.type === 'tool.completed')).toBe(false);
    await l1.abandon();

    th.failChunks = false;
    const l2 = link(th, home, registry);
    await l2.start();
    await expect.poll(runState(th, runId), poll).toBe('completed');
    const fileId = spilledOf((await th.events(sessionId)).find((e) => e.type === 'tool.completed'))![0]!.file.fileId;
    expect(await download(th, fileId)).toBe('o'.repeat(400 * 1024));
    await expect.poll(() => readdir(spool), poll).toEqual([]);
    expect(rt.calls).toBe(1);
  });

  it('a spool entry unreadable after a restart: the run ends run.incomplete and no link remains', async () => {
    const th = await startHub();
    th.failChunks = true;
    const home = await newHome();
    const spool = join(siteDir(home, siteKey(HUB_URL)), 'spool');
    const rt = bigOutput(() => 400 * 1024);
    const registry = await registryOf(rt);
    const l1 = link(th, home, registry, { spillRetry: { maxAttempts: 1000 } });
    await l1.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(async () => (await readdir(spool)).length, poll).toBe(2);
    await expect.poll(() => l1.status().lastError, poll).toBeTypeOf('string');
    await l1.abandon();
    // The entry's meta is corrupted while the agent is down.
    const meta = (await readdir(spool)).find((n) => n.endsWith('.json'))!;
    await writeFile(join(spool, meta), '{broken');

    th.failChunks = false;
    const l2 = link(th, home, registry);
    await l2.start();
    await expect.poll(runState(th, runId), poll).toBe('incomplete');
    const done = (await th.events(sessionId)).find((e) => e.type === 'tool.completed');
    expect(spilledOf(done)).toBeUndefined();
    expect(done?.payload).toMatchObject({ toolId: 't1', output: 'o'.repeat(SPILL_PREVIEW_BYTES), truncated: true, originalBytes: 400 * 1024 });
    expect(th.calls.some((c) => c.includes('/agent/files'))).toBe(true);
    expect(await readdir(spool)).toEqual([]);
  });

  it('a spool over its bound evicts the oldest field like a failed upload', async () => {
    const th = await startHub();
    th.failChunks = true;
    const home = await newHome();
    const rt = scripted(async function* () {
      for (const t of ['t1', 't2', 't3']) {
        yield { type: 'tool.started', toolId: t, name: 'Bash', kind: 'shell' };
        yield { type: 'tool.completed', toolId: t, output: t.repeat(150 * 1024) };
      }
      yield { type: 'run.ended', outcome: 'completed' };
    });
    const l = new SiteLink({
      site: { hubUrl: HUB_URL, token: TOKEN, transport: 'http' },
      home,
      registry: await registryOf(rt),
      guard: unrestrictedGrantGuard(),
      hello: { agentVersion: '1.0.0-test', name: 'box', os: 'linux' },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      fetch: th.fetch,
      backoff: { minMs: 10, maxMs: 50 },
      spillRetry: { maxAttempts: 1000 },
      flushDelayMs: 5,
      // Room for two of the three 300 KiB fields.
      spool: { maxBytes: 700 * 1024 },
    });
    closers.push(() => l.stop());
    await l.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(async () => (await readdir(join(siteDir(home, siteKey(HUB_URL)), 'spool'))).length, poll).toBe(4);
    th.failChunks = false;
    await expect.poll(runState(th, runId), poll).toBe('incomplete');
    const done = (await th.events(sessionId)).filter((e) => e.type === 'tool.completed');
    expect(done.map((e) => (e.payload as { truncated?: boolean }).truncated)).toEqual([true, undefined, undefined]);
    expect(done.map((e) => spilledOf(e)?.length)).toEqual([undefined, 1, 1]);
  });

  it('older hub (404) falls back to truncation', async () => {
    const th = await startHub();
    th.filesStatus = 404;
    let size = 5 * 1024 * 1024;
    const home = await newHome();
    const l = link(th, home, await registryOf(bigOutput(() => size)));
    await l.start();
    const sessionId = await readySession(th);
    const r1 = await startRun(th, sessionId, 'k1');
    await expect.poll(runState(th, r1), poll).toBe('incomplete');
    const events = await th.events(sessionId);
    const done = events.find((e) => e.type === 'tool.completed');
    expect(done?.payload).toEqual({ toolId: 't1', output: '', truncated: true, originalBytes: expect.any(Number) });
    expect(events.find((e) => e.type === 'run.incomplete')?.payload).toMatchObject({ reason: 'outbox_overflow', outcome: 'run.completed' });
    // Under the report limit, the field goes inline whole, as before files existed.
    size = 300 * 1024;
    const r2 = await startRun(th, sessionId, 'k2');
    await expect.poll(runState(th, r2), poll).toBe('completed');
    const inline = (await th.events(sessionId)).filter((e) => e.type === 'tool.completed').at(-1);
    expect(inline?.payload).toEqual({ toolId: 't1', output: 'o'.repeat(size) });
    await expect.poll(() => l.status().outbox.count, poll).toBe(0);
    expect(await readdir(join(siteDir(home, siteKey(HUB_URL)), 'spool'))).toEqual([]);
  });

  it('a 5xx from the file routes is retried; earlier reports and commands still flow', async () => {
    const th = await startHub();
    th.filesStatus = 503;
    const size = 400 * 1024;
    let aborted = false;
    const rt = scripted(async function* (_input, ctx) {
      yield { type: 'tool.started', toolId: 't1', name: 'Bash', kind: 'shell' };
      yield { type: 'tool.completed', toolId: 't1', output: 'o'.repeat(size) };
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      aborted = true;
    });
    const l = link(th, await newHome(), await registryOf(rt), { spillRetry: { maxAttempts: 1000 } });
    await l.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    // The report before the blocked one is delivered while the upload keeps failing.
    await expect.poll(async () => (await th.events(sessionId)).some((e) => e.type === 'tool.started'), poll).toBe(true);
    await expect.poll(() => th.calls.filter((c) => c === 'POST /uncage/agent/files').length, poll).toBeGreaterThanOrEqual(3);
    expect((await th.events(sessionId)).some((e) => e.type === 'tool.completed')).toBe(false);
    // Commands still arrive: the cancel reaches the runtime.
    await th.api('POST', `/runs/${runId}/cancel`, {});
    await expect.poll(() => aborted, poll).toBe(true);
    expect(l.status().state).toBe('online');
    // The hub's file routes recover: the file is uploaded, then the blocked reports go out.
    th.filesStatus = undefined;
    await expect.poll(runState(th, runId), poll).toBe('cancelled');
    const fileId = spilledOf((await th.events(sessionId)).find((e) => e.type === 'tool.completed'))![0]!.file.fileId;
    expect(await download(th, fileId)).toBe('o'.repeat(size));
    // Never torn down: one hello for the whole test.
    expect(th.calls.filter((c) => c.endsWith('/agent/hello'))).toHaveLength(1);
  });

  it('a network error on the file routes is retried without reconnecting', async () => {
    const th = await startHub();
    th.filesNetwork = true;
    th.filesFailLeft = 3;
    const size = 2 * 1024 * 1024 + 5;
    const l = link(th, await newHome(), await registryOf(bigOutput(() => size)));
    await l.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
    expect(th.filesFailLeft).toBe(0);
    const fileId = spilledOf((await th.events(sessionId)).find((e) => e.type === 'tool.completed'))![0]!.file.fileId;
    expect(await download(th, fileId)).toBe('o'.repeat(size));
    expect(th.calls.filter((c) => c.endsWith('/agent/hello'))).toHaveLength(1);
  });

  it('a file route that keeps failing falls back to truncation; later reports still flow', async () => {
    const th = await startHub();
    th.filesStatus = 502;
    let size = 5 * 1024 * 1024;
    const home = await newHome();
    const l = link(th, home, await registryOf(bigOutput(() => size)), { spillRetry: { maxAttempts: 3 } });
    await l.start();
    const sessionId = await readySession(th);
    const r1 = await startRun(th, sessionId, 'k1');
    await expect.poll(runState(th, r1), poll).toBe('incomplete');
    const events = await th.events(sessionId);
    expect(events.find((e) => e.type === 'tool.completed')?.payload).toEqual({
      toolId: 't1',
      output: '',
      truncated: true,
      originalBytes: expect.any(Number),
    });
    expect(events.find((e) => e.type === 'run.incomplete')?.payload).toMatchObject({ reason: 'outbox_overflow', outcome: 'run.completed' });
    expect(th.calls.filter((c) => c === 'POST /uncage/agent/files').length).toBeGreaterThanOrEqual(3);
    // A later run with a small output goes through as usual, on the same link.
    size = 1000;
    const r2 = await startRun(th, sessionId, 'k2');
    await expect.poll(runState(th, r2), poll).toBe('completed');
    await expect.poll(() => l.status().outbox.count, poll).toBe(0);
    expect(await readdir(join(siteDir(home, siteKey(HUB_URL)), 'spool'))).toEqual([]);
    expect(th.calls.filter((c) => c.endsWith('/agent/hello'))).toHaveLength(1);
  });

  it('a spilled field over the hub maxFileBytes falls back to truncation', async () => {
    const th = await startHub({ maxFileBytes: 1024 * 1024 });
    const l = link(th, await newHome(), await registryOf(bigOutput(() => 5 * 1024 * 1024)));
    await l.start();
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('incomplete');
    const done = (await th.events(sessionId)).find((e) => e.type === 'tool.completed');
    expect(done?.payload).toEqual({ toolId: 't1', output: '', truncated: true, originalBytes: expect.any(Number) });
  });

  it('a 409 gap mid-session is adopted and the flush loop goes on', async () => {
    const th = await startHub();
    const rt = scripted(chatty);
    const l = link(th, await newHome(), await registryOf(rt));
    await l.start();
    const sessionId = await readySession(th);
    let skewed = 0;
    th.reportsBody = (b) => {
      if (skewed > 0) return b;
      skewed++;
      return { ...b, from: (b.from as number) + 5 };
    };
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
    expect(th.reportStatuses).toContain(409);
    expect(th.calls.filter((c) => c.endsWith('/agent/hello'))).toHaveLength(1);
    const types = (await th.events(sessionId)).map((e) => e.type);
    expect(types.slice(3)).toEqual(['run.started', 'message.started', 'message.delta', 'message.delta', 'message.delta', 'message.completed', 'run.completed']);
    expect(l.status().state).toBe('online');
  });

  it('stop() during a pending hello resolves', async () => {
    const th = await startHub();
    let helloSeen!: () => void;
    const helloPending = new Promise<void>((r) => (helloSeen = r));
    const pass = th.fetch;
    th.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (!new URL(req.url).pathname.endsWith('/agent/hello')) return pass(input, init);
      helloSeen();
      // a hub that never answers the hello (the request ends only when it is aborted)
      return new Promise<Response>((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }));
    };
    const rt = scripted(chatty);
    const l = link(th, await newHome(), await registryOf(rt));
    await l.start();
    await helloPending;
    const started = Date.now();
    await l.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(l.status().state).toBe('stopped');
  });

  it('stop() waits at most 5 s for a command stuck in the guard; the run never starts', async () => {
    const th = await startHub();
    let hang = false;
    let entered!: () => void;
    const inGuard = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const guard: GrantGuard = {
      async check(_site, a) {
        if (hang && a.kind === 'command' && a.op === 'startRun') {
          entered();
          await released;
        }
        return { allow: true, grantRef: null };
      },
    };
    const rt = scripted(blocking);
    const l = link(th, await newHome(), await registryOf(rt), { guard });
    await l.start();
    const sessionId = await readySession(th);
    hang = true;
    await startRun(th, sessionId);
    await inGuard;
    const started = Date.now();
    await l.stop();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(4500);
    expect(took).toBeLessThan(9000);
    expect(l.status().state).toBe('stopped');
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(rt.calls).toBe(0);
  }, 20_000);
});

describe('createAgent', () => {
  it('refuses two sites with the same site key', () => {
    expect(() =>
      createAgent({
        sites: [
          { hubUrl: 'https://a.test/uncage', token: 't' },
          { hubUrl: 'https://A.test/other', token: 't' },
        ],
        runtimes: [],
        grants: unrestrictedGrantGuard(),
      }),
    ).toThrow(/a\.test/);
  });

  it('starts every site with the shared registry and stops them', async () => {
    const th = await startHub();
    const rt = scripted(chatty);
    const home = await newHome();
    const agent = createAgent({
      home,
      sites: [{ hubUrl: HUB_URL, token: TOKEN, transport: 'http' }],
      runtimes: [{ id: 'fake', load: async () => rt }],
      grants: unrestrictedGrantGuard(),
      // The scripted runtime runs in this process: no OS sandbox to confine it.
      environment: defaultRunEnvironment({ home }),
      fetch: th.fetch,
    });
    closers.push(() => agent.stop());
    await agent.start();
    expect(agent.runtimes()).toEqual([
      { id: 'fake', displayName: 'fake', available: true, version: '1', login: 'ok', capabilities: TEST_CAPABILITIES },
    ]);
    const sessionId = await readySession(th);
    const runId = await startRun(th, sessionId);
    await expect.poll(runState(th, runId), poll).toBe('completed');
    const machine = await th.store.tx((t) => t.getMachine('m1'));
    expect(machine?.agentVersion).toMatch(/^1\.0\.0/);
    expect(agent.status()).toMatchObject([{ hubUrl: HUB_URL, state: 'online' }]);
    await agent.stop();
    expect(agent.status()).toMatchObject([{ state: 'stopped' }]);
  });
});
