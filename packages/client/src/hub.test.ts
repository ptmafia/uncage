import { FakeAgent, HARNESS_USER_HEADER, startHubHarness, startNodeHub, type FakeScript, type HubHarness, type NodeHub } from '@uncage/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUncageClient, type ConnectionState, type HubEvent, type UncageClient, type UncageClientError } from './index.js';

/**
 * `@uncage/client` against a real in-process `@uncage/hub` (PGlite store, test `getUser` reading
 * `x-uncage-test-user`) driven by a scripted agent.
 */

const USER = 'u1';

/**
 * prompt `go`: a reply streamed in two halves around an approval (the second half after the
 * decision). prompt `wait`: started, then nothing until cancelled.
 */
const script: FakeScript = {
  onStartRun: (cmd) =>
    cmd.prompt === 'wait'
      ? [{ kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } }]
      : [
          { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
          { kind: 'event', type: 'message.started', payload: { messageId: `msg_${cmd.runId}`, role: 'assistant' } },
          { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${cmd.runId}`, chunkIndex: 0, text: '你好，' } },
          'flush',
          { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${cmd.runId}`, chunkIndex: 1, text: 'wor' } },
          { kind: 'event', type: 'approval.requested', payload: { approval: { id: `apr_${cmd.runId}`, runId: cmd.runId, title: 'Continue?' } } },
        ],
  onDecide: (_args, ctx) => [
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${ctx.runId}`, chunkIndex: 2, text: 'ld 🙂' } },
    'flush',
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${ctx.runId}`, chunkIndex: 3, text: '!' } },
    { kind: 'event', type: 'message.completed', payload: { messageId: `msg_${ctx.runId}`, text: '你好，world 🙂!' } },
    { kind: 'event', type: 'run.completed', payload: { runId: ctx.runId, durationMs: 1 } },
  ],
};

let harness: HubHarness | undefined;
let nodeHub: NodeHub | undefined;
let agent: FakeAgent | undefined;
const subs: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const s of subs.splice(0)) s.close();
  await agent?.stop();
  await nodeHub?.close();
  await harness?.close();
  agent = nodeHub = harness = undefined;
  vi.unstubAllGlobals();
});

async function withAgent(h: HubHarness): Promise<void> {
  agent = new FakeAgent({ baseUrl: h.baseUrl, token: h.machineToken, fetch: h.fetchAs(USER), script, retryMs: 20 });
  await agent.start();
}

async function readySession(client: UncageClient, machineId: string): Promise<string> {
  const session = await client.createSession({ machineId, runtime: 'fake', title: 'Client test' });
  expect(session.status).toBe('pending');
  await vi.waitFor(async () => expect((await client.listSessions()).find((s) => s.id === session.id)?.status).toBe('ready'), { timeout: 5_000 });
  return session.id;
}

function recorder() {
  const events: HubEvent[] = [];
  const states: ConnectionState[] = [];
  const errors: UncageClientError[] = [];
  return {
    events,
    states,
    errors,
    h: { onEvent: (e: HubEvent) => void events.push(e), onState: (s: ConnectionState) => void states.push(s), onError: (e: UncageClientError) => void errors.push(e) },
    of: (type: string) => events.filter((e) => e.type === type),
  };
}

/** Every event once, in order, with no gap: seqs are exactly 1..n. */
function expectContiguous(events: HubEvent[]) {
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
}

/** The text of a message rebuilt from its deltas. */
const deltaText = (events: HubEvent[]) =>
  events
    .filter((e) => e.type === 'message.delta')
    .map((e) => (e.payload as { text: string }).text)
    .join('');

const completedText = (events: HubEvent[]) => (events.find((e) => e.type === 'message.completed')?.payload as { text: string } | undefined)?.text;

describe('@uncage/client against a real hub', () => {
  it('every method hits its 1.0 route', { timeout: 20_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }));
    await withAgent(h);
    const client = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });

    const [machine] = await client.machines();
    expect(machine).toMatchObject({ id: h.machineId, name: 'fake-agent', online: true });
    expect((await client.siteInfo()).origin).toBe('https://site.test');

    const sessionId = await readySession(client, h.machineId);
    const updated = await client.updateSettings(sessionId, { model: 'fake-model' });
    expect(updated.settings).toEqual({ model: 'fake-model' });
    expect((await client.updateSettings(sessionId, { model: null })).settings).toEqual({});

    const file = await client.uploadFile(sessionId, new File(['hello file'], 'notes "v2".txt', { type: 'text/plain' }));
    expect(file).toMatchObject({ sessionId, name: 'notes "v2".txt', mediaType: 'text/plain', bytes: 10, state: 'ready', origin: 'upload' });
    const download = await h.fetchAs(USER)(client.fileUrl(file.id));
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain('attachment');
    expect(await download.text()).toBe('hello file');
    expect((await h.fetchAs(USER)(client.fileUrl(file.id, { inline: true }))).status).toBe(200);

    const r = recorder();
    subs.push(client.subscribe(sessionId, r.h));
    const run = await client.startRun(sessionId, { prompt: 'go', permission: 'read', attachments: [file.id] });
    expect(run).toMatchObject({ sessionId, state: 'queued' });
    await vi.waitFor(() => expect(r.of('approval.requested')).toHaveLength(1), { timeout: 5_000 });
    const queued = r.of('run.queued')[0]!.payload as { permission: string; attachments: Array<{ fileId: string }> };
    expect(queued.permission).toBe('read');
    expect(queued.attachments.map((a) => a.fileId)).toEqual([file.id]);
    const approval = await client.decide(`apr_${run.id}`, 'allow');
    expect(approval).toMatchObject({ id: `apr_${run.id}`, decision: 'allow' });
    await vi.waitFor(() => expect(r.of('run.completed')).toHaveLength(1), { timeout: 5_000 });
    expect(deltaText(r.events)).toBe(completedText(r.events));

    const waiting = await client.startRun(sessionId, { prompt: 'wait' });
    await vi.waitFor(() => expect(r.of('run.started').map((e) => e.runId)).toContain(waiting.id), { timeout: 5_000 });
    expect((await client.cancelRun(waiting.id)).id).toBe(waiting.id);
    await vi.waitFor(() => expect(r.of('run.cancelled').map((e) => e.runId)).toContain(waiting.id), { timeout: 5_000 });
    expectContiguous(r.events);
    expect(r.states).toContain('live');

    const pair = { challenge: 'A'.repeat(43), callback: 'http://127.0.0.1:45678/cb', state: 'st_1' };
    const info = await client.pairInfo(pair);
    expect(info).toMatchObject({ origin: 'https://site.test', account: { id: USER } });
    expect(info.manifestHash).toBeTypeOf('string');
    expect((await client.approvePair(pair)).redirect).toMatch(/^http:\/\/127\.0\.0\.1:45678\/cb\?code=[^&]+&state=st_1$/);
    const ticket = await client.issueTicket();
    expect(ticket.command).toBe(`uncage connect https://site.test --ticket ${ticket.ticket}`);
    expect(ticket.warning).toContain('Do not send');

    await client.revokeMachine(h.machineId);
    expect(await client.machines()).toEqual([]);

    // Another user's ids are 404 and terminal.
    const other = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs('u2') });
    await expect(other.updateSettings(sessionId, { model: 'x' })).rejects.toMatchObject({ code: 'not_found', status: 404, terminal: true });
    const o = recorder();
    subs.push(other.subscribe(sessionId, o.h));
    await vi.waitFor(() => expect(o.states.at(-1)).toBe('failed'));
    expect(o.errors).toEqual([expect.objectContaining({ code: 'not_found', status: 404, terminal: true })]);
    // Without a user: 401 terminal.
    const anon = createUncageClient({ baseUrl: h.baseUrl, fetch: (u, i) => h.hubs[0]!.handle(new Request(u, i)) as Promise<Response> });
    await expect(anon.machines()).rejects.toMatchObject({ code: 'unauthorized', status: 401, terminal: true });
  });

  it('resumes after a mid-stream drop without duplicates', { timeout: 30_000 }, async () => {
    const nh = (nodeHub = await startNodeHub({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }, { webSocket: false }));
    const h = nh.harness;
    await withAgent(h);
    let streams = 0;
    const client = createUncageClient({
      baseUrl: nh.urls[0]!,
      headers: () => ({ [HARNESS_USER_HEADER]: USER }),
      fetch: (u, i) => {
        if (new Headers(i?.headers).get('accept')?.includes('text/event-stream')) streams++;
        return fetch(u, i);
      },
    });
    const sessionId = await readySession(client, h.machineId);
    const r = recorder();
    subs.push(client.subscribe(sessionId, r.h));
    await vi.waitFor(() => expect(r.states).toContain('live'));
    const run = await client.startRun(sessionId, { prompt: 'go' });
    await vi.waitFor(() => expect(r.of('approval.requested')).toHaveLength(1), { timeout: 5_000 });
    expect(deltaText(r.events)).toBe('你好，wor');

    // The proxy kills the stream mid-message.
    nh.dropConnections();
    await vi.waitFor(() => expect(r.states.at(-1)).toBe('reconnecting'));
    await client.decide(`apr_${run.id}`, 'allow');
    await vi.waitFor(() => expect(r.of('run.completed')).toHaveLength(1), { timeout: 10_000 });
    expect(r.states.at(-1)).toBe('live');
    expect(streams).toBeGreaterThanOrEqual(2);
    expectContiguous(r.events);
    expect(deltaText(r.events)).toBe(completedText(r.events));
    expect(completedText(r.events)).toBe('你好，world 🙂!');
  });

  it('normal stream end resumes from the cursor immediately', { timeout: 30_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000, streamMaxMs: 1_200 }));
    await withAgent(h);
    const sse: Array<{ at: number; lastEventId: string | null }> = [];
    const hubFetch = h.fetchAs(USER);
    const client = createUncageClient({
      baseUrl: h.baseUrl,
      fetch: (u, i) => {
        const headers = new Headers(i?.headers);
        if (headers.get('accept')?.includes('text/event-stream')) sse.push({ at: Date.now(), lastEventId: headers.get('last-event-id') });
        return hubFetch(u, i);
      },
    });
    const sessionId = await readySession(client, h.machineId);
    const r = recorder();
    subs.push(client.subscribe(sessionId, r.h));
    await vi.waitFor(() => expect(r.events.length).toBeGreaterThanOrEqual(1));
    const run = await client.startRun(sessionId, { prompt: 'go' });
    await vi.waitFor(() => expect(r.of('approval.requested')).toHaveLength(1), { timeout: 5_000 });
    // Let the hub end the stream (streamMaxMs) at least twice.
    await vi.waitFor(() => expect(sse.length).toBeGreaterThanOrEqual(3), { timeout: 8_000 });
    await client.decide(`apr_${run.id}`, 'allow');
    await vi.waitFor(() => expect(r.of('run.completed')).toHaveLength(1), { timeout: 5_000 });
    expectContiguous(r.events);
    expect(deltaText(r.events)).toBe(completedText(r.events));
    // Each resume came straight after the window closed, from the cursor.
    for (let i = 1; i < sse.length; i++) {
      expect(sse[i]!.at - sse[i - 1]!.at).toBeGreaterThanOrEqual(1_100);
      expect(sse[i]!.at - sse[i - 1]!.at).toBeLessThan(2_500);
      expect(Number(sse[i]!.lastEventId)).toBeGreaterThanOrEqual(1);
    }
    expect(r.states).not.toContain('reconnecting');
  });

  it('falls back to long-poll when the body is not streamable', { timeout: 30_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 3_000 }));
    await withAgent(h);
    const hubFetch = h.fetchAs(USER);
    const polls: URL[] = [];
    const client = createUncageClient({
      baseUrl: h.baseUrl,
      // A platform (older React Native, a buffering proxy) whose responses have no readable body.
      fetch: async (u, i) => {
        const res = await hubFetch(u, i);
        if (new Headers(i?.headers).get('accept')?.includes('text/event-stream')) {
          await res.body?.cancel();
          return new Response(null, { status: res.status, headers: res.headers });
        }
        if (String(u).includes('/events')) polls.push(new URL(String(u)));
        return res;
      },
    });
    const sessionId = await readySession(client, h.machineId);
    const r = recorder();
    subs.push(client.subscribe(sessionId, r.h));
    const run = await client.startRun(sessionId, { prompt: 'go' });
    await vi.waitFor(() => expect(r.of('approval.requested')).toHaveLength(1), { timeout: 5_000 });
    await client.decide(`apr_${run.id}`, 'allow');
    await vi.waitFor(() => expect(r.of('run.completed')).toHaveLength(1), { timeout: 5_000 });
    expectContiguous(r.events);
    expect(deltaText(r.events)).toBe(completedText(r.events));
    expect(r.states).toContain('polling');
    expect(r.states).not.toContain('live');
    expect(polls.length).toBeGreaterThan(0);
    for (const p of polls) expect(p.searchParams.get('wait')).toBe('25');
  });

  it('pause closes the stream and resume continues from the cursor', { timeout: 30_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }));
    await withAgent(h);
    const hubFetch = h.fetchAs(USER);
    const signals: AbortSignal[] = [];
    const client = createUncageClient({
      baseUrl: h.baseUrl,
      fetch: (u, i) => {
        if (String(u).includes('/events') && i?.signal) signals.push(i.signal);
        return hubFetch(u, i);
      },
    });
    const sessionId = await readySession(client, h.machineId);
    const r = recorder();
    const sub = client.subscribe(sessionId, r.h);
    subs.push(sub);
    await vi.waitFor(() => expect(r.events.length).toBeGreaterThanOrEqual(1));
    sub.pause();
    expect(r.states.at(-1)).toBe('paused');
    expect(signals.every((s) => s.aborted)).toBe(true);
    const before = r.events.length;
    const opened = signals.length;
    // The app is in the background: the run happens, nothing is delivered.
    const run = await client.startRun(sessionId, { prompt: 'go' });
    await vi.waitFor(async () => expect((await h.store.tx((t) => t.readEvents(sessionId, 0, 100))).some((e) => e.type === 'approval.requested')).toBe(true), { timeout: 5_000 });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.events).toHaveLength(before);
    expect(signals).toHaveLength(opened);
    sub.resume();
    await client.decide(`apr_${run.id}`, 'allow');
    await vi.waitFor(() => expect(r.of('run.completed')).toHaveLength(1), { timeout: 5_000 });
    expect(sub.cursor).toBe(r.events.at(-1)!.seq);
    expectContiguous(r.events);
    expect(deltaText(r.events)).toBe(completedText(r.events));
  });

  it('startRun retry reuses the idempotency key (one run on the hub)', { timeout: 20_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }));
    await withAgent(h);
    const hubFetch = h.fetchAs(USER);
    const keys: string[] = [];
    let lose = true;
    const client = createUncageClient({
      baseUrl: h.baseUrl,
      fetch: async (u, i) => {
        const res = await hubFetch(u, i);
        if (String(u).endsWith('/runs')) {
          keys.push((JSON.parse(String(i?.body)) as { idempotencyKey: string }).idempotencyKey);
          // The hub committed the run, but the response is lost on the way back.
          if (lose) {
            lose = false;
            throw new TypeError('network connection was lost');
          }
        }
        return res;
      },
    });
    const sessionId = await readySession(client, h.machineId);
    const run = await client.startRun(sessionId, { prompt: 'wait' });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    const events = await h.store.tx((t) => t.readEvents(sessionId, 0, 100));
    expect(events.filter((e) => e.type === 'run.queued').map((e) => e.runId)).toEqual([run.id]);
  });

  it('uploadFile: RN file objects work and a replayed key answers the same file', { timeout: 20_000 }, async () => {
    const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }));
    await withAgent(h);
    const client = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });
    const sessionId = await readySession(client, h.machineId);
    // React Native: a picked file is a `{ uri, name, type }` reference read through the global fetch.
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string | URL | Request, i?: RequestInit) =>
      String(u) === 'file:///data/photo.jpg' ? new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x00])) : realFetch(u, i),
    );
    const rnFile = { uri: 'file:///data/photo.jpg', name: '照片 ‮gpj.exe', type: 'image/jpg' };
    const a = await client.uploadFile(sessionId, rnFile, { idempotencyKey: 'pick-1' });
    expect(a).toMatchObject({ bytes: 4, mediaType: 'image/jpeg', state: 'ready' });
    // The hub sanitizes the name (bidi override stripped).
    expect(a.name).not.toContain('‮');
    const again = await client.uploadFile(sessionId, rnFile, { idempotencyKey: 'pick-1' });
    expect(again.id).toBe(a.id);
    const bytes = new Uint8Array(await (await h.fetchAs(USER)(client.fileUrl(a.id))).arrayBuffer());
    expect([...bytes]).toEqual([0xff, 0xd8, 0xff, 0x00]);
    const empty = await client.uploadFile(sessionId, new File([], 'empty.txt', { type: 'text/plain' }));
    expect(empty.bytes).toBe(0);
  });
});
