import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createAgent,
  importRuntime,
  defaultRunEnvironment,
  readAudit,
  siteDir,
  siteKey,
  unrestrictedGrantGuard,
  type Agent,
  type AgentLogger,
  type AgentOptions,
  type GrantGuard,
  type RuntimeSource,
} from '@uncage/agent';
import { defineTool } from '@uncage/hub';
import { SPILL_PREVIEW_BYTES, type HubEvent } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FAKE_CAPABILITIES, fakeRuntime, fakeRuntimeSource, type FakeRuntimeStep } from './fake-runtime.js';
import { startNodeHub, type NodeHub } from './node-hub.js';

const USER = 'u1';
const JSON_HEADERS = { 'content-type': 'application/json' };
const WAIT = { timeout: 5_000, interval: 20 };

type SessionView = { id: string; status: string; lastSeq: number };

const delta = (chunkIndex: number, text = `chunk ${chunkIndex} `): FakeRuntimeStep => ({
  emit: { type: 'message.delta', messageId: 'msg_1', text },
});
const started: FakeRuntimeStep = { emit: { type: 'message.started', messageId: 'msg_1' } };
const completed = (text: string): FakeRuntimeStep => ({ emit: { type: 'message.completed', messageId: 'msg_1', text } });

describe.each(['http', 'ws'] as const)('agent end-to-end (transport: %s)', (transport) => {
  let home: string;
  let nh: NodeHub | undefined;
  let agent: Agent | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'uncage-agent-e2e-'));
  });

  afterEach(async () => {
    await agent?.stop();
    await nh?.close();
    agent = nh = undefined;
    await rm(home, { recursive: true, force: true });
  });

  /** Starts a two-node hub; the agent talks to node 0 over real sockets, the browser to node 1. */
  async function setup(o: {
    runtimes: RuntimeSource[];
    grants?: GrantGuard;
    outbox?: AgentOptions['outbox'];
    fetch?: typeof fetch;
    echo?: (input: { text: string }) => Promise<unknown>;
  }) {
    const n = (nh = await startNodeHub({
      nodes: 2,
      longPollMs: 300,
      pollIntervalMs: 50,
      tools: o.echo
        ? [defineTool({ name: 'echo', description: 'Echoes text', input: z.object({ text: z.string() }), handler: o.echo })]
        : [],
    }));
    const h = n.harness;
    const logs: Array<{ level: string; msg: string }> = [];
    const record =
      (level: string) =>
      (msg: string): void => {
        logs.push({ level, msg });
      };
    const logger: AgentLogger = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
    /** How many times the site link (re)connected. */
    const connects = () => logs.filter((l) => l.msg === 'connected').length;
    const a = (agent = createAgent({
      home,
      sites: [{ hubUrl: n.urls[0]!, token: h.machineToken, transport }],
      runtimes: o.runtimes,
      grants: o.grants ?? unrestrictedGrantGuard(),
      // Transport and lifecycle e2e: the fake backends run unconfined (the sandbox suites are Task 11/12).
      environment: defaultRunEnvironment({ home }),
      logger,
      link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 },
      ...(o.outbox && { outbox: o.outbox }),
      ...(o.fetch && { fetch: o.fetch }),
    }));
    await a.start();
    const browser = h.fetchAs(USER, 1);
    const base = h.baseUrl;
    const auditFile = join(siteDir(home, siteKey(n.urls[0]!)), 'audit.jsonl');

    const post = (path: string, body: unknown) =>
      browser(`${base}${path}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });

    /** Creates a session on node 1 and waits until the agent settled it (ready or failed). */
    async function createSession(runtime: string): Promise<SessionView> {
      const res = await post('/api/sessions', { machineId: h.machineId, runtime });
      expect(res.status).toBe(201);
      const { session } = (await res.json()) as { session: SessionView };
      let settled: SessionView | undefined;
      await vi.waitFor(async () => {
        const s = await h.store.tx((t) => t.getSession(session.id));
        expect(['ready', 'failed']).toContain(s?.status);
        settled = s as SessionView;
      }, WAIT);
      return settled!;
    }

    async function startRun(sessionId: string, prompt = 'go'): Promise<string> {
      const res = await post(`/api/sessions/${sessionId}/runs`, { prompt, idempotencyKey: `k_${prompt}` });
      expect(res.status).toBe(202);
      return ((await res.json()) as { run: { id: string } }).run.id;
    }

    const runState = async (runId: string) => (await h.store.tx((t) => t.getRun(runId)))?.state;
    const stored = (sessionId: string) => h.store.tx((t) => t.readEvents(sessionId, 0, 10_000));

    async function waitRunState(runId: string, state: string, timeout = 5_000): Promise<void> {
      await vi.waitFor(async () => expect(await runState(runId)).toBe(state), { timeout, interval: 20 });
    }

    /** A browser following the session on node 1 with the JSON long-poll until `done` holds. */
    async function follow(sessionId: string, done: (events: HubEvent[]) => boolean): Promise<HubEvent[]> {
      const events: HubEvent[] = [];
      const deadline = Date.now() + 8_000;
      while (!done(events)) {
        if (Date.now() > deadline) throw new Error(`events never finished; got ${events.map((e) => e.type).join(', ')}`);
        const res = await browser(`${base}/api/sessions/${sessionId}/events?after=${events.at(-1)?.seq ?? 0}`);
        expect(res.status).toBe(200);
        events.push(...((await res.json()) as { events: HubEvent[] }).events);
      }
      return events;
    }

    return { n, h, a, logs, connects, post, createSession, startRun, runState, waitRunState, stored, follow, auditFile };
  }

  it('golden path across two nodes', async () => {
    const echo = vi.fn(async (input: { text: string }) => ({ echoed: input.text }));
    const rt = fakeRuntime({
      script: () => [
        started,
        delta(0, 'Echoing '),
        { approval: { kind: 'site', title: 'Call echo?', command: 'echo({"text":"hello"})' } },
        { tool: 'echo', input: { text: 'hello' } },
        completed('Echoing hello'),
        { end: 'completed' },
      ],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)], echo });
    const session = await s.createSession('fake');
    expect(session.status).toBe('ready');

    const following = s.follow(session.id, (evs) => evs.some((e) => e.type === 'run.completed'));
    following.catch(() => undefined);
    const runId = await s.startRun(session.id, 'echo hello');

    // The approval is requested through node 0; the browser decides it on node 1.
    let approvalId: string | undefined;
    await vi.waitFor(async () => {
      const ev = (await s.stored(session.id)).find((e) => e.type === 'approval.requested');
      approvalId = (ev?.payload as { approval?: { id?: string } } | undefined)?.approval?.id;
      expect(approvalId).toBeTypeOf('string');
    }, WAIT);
    const decided = await s.post(`/api/approvals/${approvalId}/decision`, { decision: 'allow' });
    expect(decided.status).toBe(200);

    const events = await following;
    await s.waitRunState(runId, 'completed');

    expect(rt.runs).toHaveLength(1);
    expect(rt.runs[0]).toMatchObject({ sessionId: session.id, runId, prompt: 'echo hello' });
    expect(rt.runs[0]!.siteTools.tools.map((t) => t.name)).toEqual(['echo']);
    expect(rt.approvals).toEqual(['allow']);
    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo.mock.calls[0]![0]).toEqual({ text: 'hello' });
    expect(rt.toolResults).toEqual([{ ok: true, result: { echoed: 'hello' } }]);

    // The browser saw every stored event once, in a contiguous 1..N sequence.
    const all = await s.stored(session.id);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: events.length }, (_, i) => i + 1));
    expect(events).toEqual(all.slice(0, events.length));
    expect(all.map((e) => e.type)).toEqual([
      'session.created',
      'session.updated',
      'run.queued',
      'run.started',
      'message.started',
      'message.delta',
      'approval.requested',
      'approval.resolved',
      'message.completed',
      'run.completed',
    ]);
    for (const e of all.filter((e) => e.type.startsWith('run.'))) expect(e.runId).toBe(runId);

    const audit = await readAudit(s.auditFile);
    const actions = audit.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['command.createSession', 'command.startRun', 'runtime.site', 'tool.echo', 'approval.decide', 'command.toolResult']),
    );
    expect(audit.find((e) => e.action === 'command.startRun')).toMatchObject({ runId, sessionId: session.id, decision: 'allow' });
    expect(audit.find((e) => e.action === 'tool.echo')).toMatchObject({ runId, decision: 'allow' });
    expect(audit.find((e) => e.action === 'approval.decide')).toMatchObject({ runId, decision: 'allow' });
    // No prompt text or tool input in the audit log.
    expect(JSON.stringify(audit)).not.toContain('echo hello');
    expect(JSON.stringify(audit)).not.toContain('"hello"');
    expect(JSON.stringify(audit)).not.toContain('echo({');
  });

  it('cancel from the browser ends the run cancelled within 2 s', async () => {
    const rt = fakeRuntime({
      script: () => [started, { waitForCancel: true }],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)] });
    const session = await s.createSession('fake');
    const runId = await s.startRun(session.id);
    await s.waitRunState(runId, 'running');

    const t0 = Date.now();
    const res = await s.post(`/api/runs/${runId}/cancel`, {});
    expect(res.status).toBe(202);
    await s.waitRunState(runId, 'cancelled', 2_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(rt.finished).toEqual([runId]);
    const types = (await s.stored(session.id)).map((e) => e.type);
    expect(types.filter((t) => t.startsWith('run.'))).toEqual(['run.queued', 'run.started', 'run.cancelled']);
  });

  it('dropped socket mid-run', async () => {
    const CHUNKS = 30;
    // http: additionally lose the response of one report post the hub has already applied.
    let lostResponses = 0;
    let reportsSeen = 0;
    const lossyFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (lostResponses === 0 && url.endsWith('/agent/reports') && res.ok && reportsSeen++ === 3) {
        lostResponses++;
        await res.body?.cancel();
        throw new TypeError('fetch failed (response lost by the test)');
      }
      return res;
    };
    // The script stops at two gates, so each drop happens mid-stream whatever the timing.
    let openFirst!: () => void;
    const first = new Promise<void>((r) => (openFirst = r));
    let openSecond!: () => void;
    const second = new Promise<void>((r) => (openSecond = r));
    const deltas = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i): FakeRuntimeStep[] => [delta(from + i), { sleepMs: 20 }]).flat();
    const rt = fakeRuntime({
      script: () => [
        started,
        ...deltas(0, 10),
        { waitFor: () => first },
        ...deltas(10, 20),
        { waitFor: () => second },
        ...deltas(20, CHUNKS),
        completed('done'),
        { end: 'completed' },
      ],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)], ...(transport === 'http' && { fetch: lossyFetch }) });
    const session = await s.createSession('fake');
    const runId = await s.startRun(session.id);

    const deltasStored = async () => (await s.stored(session.id)).filter((e) => e.type === 'message.delta').length;
    await vi.waitFor(async () => expect(await deltasStored()).toBe(10), WAIT);
    s.n.dropConnections(0);
    openFirst();
    await vi.waitFor(async () => expect(await deltasStored()).toBe(20), WAIT);
    s.n.dropConnections(0);
    openSecond();

    await s.waitRunState(runId, 'completed');
    const all = await s.stored(session.id);
    const chunks = all.filter((e) => e.type === 'message.delta').map((e) => (e.payload as { chunkIndex: number }).chunkIndex);
    expect(chunks).toEqual(Array.from({ length: CHUNKS }, (_, i) => i));
    expect(all.map((e) => e.seq)).toEqual(Array.from({ length: all.length }, (_, i) => i + 1));
    expect(all.filter((e) => e.type === 'run.started')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'message.started')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'message.completed')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'run.completed')).toHaveLength(1);
    if (transport === 'http') expect(lostResponses).toBe(1);
    // Each drop cut the link (the WebSocket, or the in-flight long-poll), so it said hello again.
    expect(s.connects()).toBeGreaterThanOrEqual(3);
    expect(s.logs.filter((l) => l.level === 'error')).toEqual([]);
  });

  it('outbox overflow', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const rt = fakeRuntime({
      script: () => [
        started,
        { waitFor: () => gate },
        ...Array.from({ length: 300 }, (_, i) => delta(i, `${String(i).padStart(4, '0')} ${'x'.repeat(95)}`)),
        completed('all of it'),
      ],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)], outbox: { maxBytes: 8 * 1024 } });
    const session = await s.createSession('fake');
    const runId = await s.startRun(session.id);
    await vi.waitFor(async () => {
      expect((await s.stored(session.id)).some((e) => e.type === 'message.started')).toBe(true);
    }, WAIT);

    // The hub becomes unreachable: open sockets are cut and new ones refused.
    s.n.setOffline(0, true);
    s.n.dropConnections(0);
    openGate();
    await vi.waitFor(() => {
      expect(rt.finished).toEqual([runId]);
      expect(s.a.status()[0]!.activeRuns).toBe(0);
      expect(s.a.status()[0]!.state).toBe('offline');
    }, WAIT);
    expect(s.a.status()[0]!.outbox.dropped).toBeGreaterThan(0);
    expect(await s.runState(runId)).toBe('running');

    const connectsOffline = s.connects();
    s.n.setOffline(0, false);
    await s.waitRunState(runId, 'incomplete');
    expect(s.connects()).toBeGreaterThan(connectsOffline);
    const all = await s.stored(session.id);
    const incomplete = all.find((e) => e.type === 'run.incomplete');
    expect(incomplete?.runId).toBe(runId);
    const payload = incomplete?.payload as { reason: string; outcome: string; droppedReports: number; runId: string };
    expect(payload).toMatchObject({ runId, reason: 'outbox_overflow', outcome: 'run.completed' });
    expect(payload.droppedReports).toBeGreaterThan(0);
    expect(all.some((e) => e.type === 'message.completed')).toBe(true);
    expect(all.some((e) => e.type === 'run.completed')).toBe(false);
    // Only incremental events were dropped: the newest deltas survive, the stored count plus the
    // dropped count accounts for every delta.
    const deltas = all.filter((e) => e.type === 'message.delta');
    expect(deltas.length).toBeLessThan(300);
    expect(deltas.length + payload.droppedReports).toBe(300);
    expect((deltas.at(-1)!.payload as { chunkIndex: number }).chunkIndex).toBe(299);
  });

  it('grant denied startRun fails the run with grant_denied', async () => {
    const rt = fakeRuntime({ script: () => [] });
    const grants: GrantGuard = {
      check: (_site, action) =>
        action.kind === 'command' && action.op === 'startRun'
          ? { allow: false, grantRef: 'grant_test', code: 'grant_denied', message: 'runs are not granted' }
          : { allow: true, grantRef: null },
    };
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)], grants });
    const session = await s.createSession('fake');
    expect(session.status).toBe('ready');
    const runId = await s.startRun(session.id);
    await s.waitRunState(runId, 'failed');

    expect(rt.runs).toEqual([]);
    const failed = (await s.stored(session.id)).find((e) => e.type === 'run.failed');
    expect(failed?.payload).toMatchObject({ runId, error: { code: 'grant_denied', message: 'runs are not granted' } });
    const audit = await readAudit(s.auditFile);
    expect(audit.find((e) => e.action === 'command.startRun')).toMatchObject({
      runId,
      decision: 'deny',
      grantRef: 'grant_test',
      detail: expect.objectContaining({ code: 'grant_denied' }),
    });
  });

  it('a broken runtime does not affect the others', async () => {
    const brokenFile = join(home, 'broken-runtime.mjs');
    await writeFile(brokenFile, "throw new Error('broken runtime: failed at import');\n");
    const helloBodies: Array<{ runtimes: unknown }> = [];
    const spyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/agent/hello') && typeof init?.body === 'string') helloBodies.push(JSON.parse(init.body) as { runtimes: unknown });
      return fetch(input, init);
    };
    const rt = fakeRuntime({
      script: () => [completed('fine')],
    });
    const s = await setup({
      runtimes: [importRuntime('broken', pathToFileURL(brokenFile).href), fakeRuntimeSource(rt)],
      ...(transport === 'http' && { fetch: spyFetch }),
    });

    const expected = [
      { id: 'broken', available: false, reason: expect.stringContaining('broken runtime: failed at import') },
      {
        id: 'fake',
        displayName: 'Fake runtime',
        available: true,
        version: expect.any(String),
        login: 'ok',
        capabilities: FAKE_CAPABILITIES,
      },
    ];
    expect(s.a.runtimes()).toEqual(expected);
    if (transport === 'http') {
      await vi.waitFor(() => expect(helloBodies.length).toBeGreaterThan(0), WAIT);
      // The hello also says whether each loaded runtime's state is per site (no credential env here: shared)
      // and what confines its runs (this suite runs unsandboxed, so the fake's inner sandbox stays on).
      expect(helloBodies[0]!.runtimes).toEqual([expected[0], { ...expected[1], isolation: 'shared', outerSandbox: 'none', innerSandbox: true }]);
    }

    const broken = await s.createSession('broken');
    expect(broken.status).toBe('failed');
    const updated = (await s.stored(broken.id)).find((e) => e.type === 'session.updated');
    expect(updated?.payload).toMatchObject({ session: { status: 'failed' }, error: { code: 'runtime_unavailable' } });

    const ok = await s.createSession('fake');
    expect(ok.status).toBe('ready');
    const runId = await s.startRun(ok.id);
    await s.waitRunState(runId, 'completed');
    expect(rt.runs).toHaveLength(1);
  });

  it('a runtime that fails or throws ends the run failed', async () => {
    const rt = fakeRuntime({
      script: (input) =>
        input.prompt === 'fail'
          ? [{ fail: { code: 'runtime_error', message: 'scripted failure' } }]
          : input.prompt === 'throw'
            ? [{ throw: 'scripted throw' }]
            : [{ returnWithoutEnd: true }],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)] });
    const session = await s.createSession('fake');
    for (const prompt of ['fail', 'throw', 'silent']) {
      const runId = await s.startRun(session.id, prompt);
      await s.waitRunState(runId, 'failed');
      const failed = (await s.stored(session.id)).filter((e) => e.type === 'run.failed').at(-1);
      expect(failed?.payload).toMatchObject({ runId, error: { code: 'runtime_error' } });
    }
    expect(rt.finished).toHaveLength(3);
  });

  it('revocation stops the agent', async () => {
    let fetches = 0;
    const countingFetch: typeof fetch = (input, init) => (fetches++, fetch(input, init));
    const rt = fakeRuntime({ script: () => [{ waitForCancel: true }] });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)], fetch: countingFetch });
    const session = await s.createSession('fake');
    const runId = await s.startRun(session.id);
    await s.waitRunState(runId, 'running');
    expect(s.a.status()[0]!.state).toBe('online');
    expect(s.a.status()[0]!.transport).toBe(transport);

    await s.h.store.tx((t) => t.updateMachine(s.h.machineId, { revokedAt: new Date().toISOString() }));
    await vi.waitFor(() => expect(s.a.status()[0]!.state).toBe('revoked'), WAIT);

    // The active run was stopped and the revocation audited.
    await vi.waitFor(() => {
      expect(rt.finished).toEqual([runId]);
      expect(s.a.status()[0]!.activeRuns).toBe(0);
    }, WAIT);
    await vi.waitFor(async () => {
      expect((await readAudit(s.auditFile)).some((e) => e.action === 'site.revoked')).toBe(true);
    }, WAIT);

    // It stays stopped: no request and no reconnect attempt follows.
    const before = { fetches, connections: s.n.connections(0) };
    if (transport === 'http') expect(before.fetches).toBeGreaterThan(0);
    else expect(before.fetches).toBe(0);
    await new Promise((r) => setTimeout(r, 400));
    expect({ fetches, connections: s.n.connections(0) }).toEqual(before);
    expect(s.a.status()[0]!.state).toBe('revoked');
  });

  it('attachment reaches the fake runtime as a file path', async () => {
    const body = 'notes for the run\n'.repeat(100);
    let seen: { path: string; text: string } | undefined;
    const rt = fakeRuntime({
      capabilities: { attachments: { images: false, files: true, maxBytes: 1024 * 1024 } },
      script: (input) => {
        // Read while the run lives (the scratch dir goes with it).
        const a = input.attachments[0]!;
        seen = { path: a.path, text: readFileSync(a.path, 'utf8') };
        return [completed('read it'), { end: 'completed' }];
      },
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)] });
    const session = await s.createSession('fake');
    const browser = s.h.fetchAs(USER, 1);
    const up = await browser(`${s.h.baseUrl}/api/sessions/${session.id}/files`, {
      method: 'POST',
      headers: { 'x-uncage-upload': '1', 'x-uncage-filename': encodeURIComponent('../notes.txt'), 'content-type': 'text/plain' },
      body,
    });
    expect(up.status).toBe(201);
    const { file } = (await up.json()) as { file: { id: string } };
    const res = await s.post(`/api/sessions/${session.id}/runs`, { prompt: 'read', idempotencyKey: 'k_att', attachments: [file.id] });
    expect(res.status).toBe(202);
    const runId = ((await res.json()) as { run: { id: string } }).run.id;
    await s.waitRunState(runId, 'completed');
    expect(seen?.text).toBe(body);
    expect(rt.runs[0]!.attachments).toEqual([{ name: 'notes.txt', mediaType: 'text/plain', path: seen!.path }]);
    expect(seen!.path).toBe(join(rt.runs[0]!.exec.scratchDir, 'attachments', '1-notes.txt'));
  });

  it('large output becomes a downloadable file', { timeout: 20_000 }, async () => {
    const size = 5 * 1024 * 1024;
    const rt = fakeRuntime({
      script: () => [
        { emit: { type: 'tool.started', toolId: 't1', name: 'Bash', kind: 'shell' } },
        { emit: { type: 'tool.completed', toolId: 't1', output: 'z'.repeat(size) } },
        { end: 'completed' },
      ],
    });
    const s = await setup({ runtimes: [fakeRuntimeSource(rt)] });
    const session = await s.createSession('fake');
    const runId = await s.startRun(session.id);
    await s.waitRunState(runId, 'completed', 15_000);
    const done = (await s.stored(session.id)).find((e) => e.type === 'tool.completed');
    const payload = done!.payload as { output: string; spilled: Array<{ field: string; file: { fileId: string; bytes: number } }> };
    expect(payload.output).toBe('z'.repeat(SPILL_PREVIEW_BYTES));
    expect(payload.spilled).toEqual([{ field: 'output', file: expect.objectContaining({ bytes: size }) }]);
    const res = await s.h.fetchAs(USER, 1)(`${s.h.baseUrl}/api/files/${payload.spilled[0]!.file.fileId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
    const bytes = await res.text();
    expect(bytes.length).toBe(size);
    expect(bytes).toBe('z'.repeat(size));
  });
});
