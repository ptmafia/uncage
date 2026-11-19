// @vitest-environment node
import { createUncageClient, type UncageClient } from '@uncage/client';
import { FakeAgent, startHubHarness, type FakeScript, type HubHarness } from '@uncage/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './adapters.js';
import { createUncageStore, type UncageStore } from './store.js';
import type { ApprovalItem, AssistantMessageItem, ToolItem, UserMessageItem } from './state.js';
import { fakeVisibility } from './test-fixtures.js';

/**
 * The headless store against a real in-process `@uncage/hub` (PGlite store) and a scripted agent,
 * the same harness `@uncage/client` is tested with.
 */

const USER = 'u1';

const script: FakeScript = {
  onStartRun: (cmd) => [
    { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
    { kind: 'event', type: 'message.started', payload: { messageId: `msg_${cmd.runId}`, role: 'assistant' } },
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${cmd.runId}`, chunkIndex: 0, text: '你好，' } },
    'flush',
    { kind: 'event', type: 'tool.started', payload: { toolId: `tool_${cmd.runId}`, name: 'Bash', title: 'ls' } },
    { kind: 'event', type: 'tool.completed', payload: { toolId: `tool_${cmd.runId}`, output: 'a.txt' } },
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${cmd.runId}`, chunkIndex: 1, text: 'wor' } },
    { kind: 'event', type: 'approval.requested', payload: { approval: { id: `apr_${cmd.runId}`, runId: cmd.runId, title: 'Continue?' } } },
  ],
  onDecide: (_args, ctx) => [
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${ctx.runId}`, chunkIndex: 2, text: 'ld 🙂' } },
    'flush',
    { kind: 'event', type: 'message.completed', payload: { messageId: `msg_${ctx.runId}`, text: '你好，world 🙂' } },
    { kind: 'event', type: 'run.completed', payload: { runId: ctx.runId, durationMs: 1 } },
  ],
};

let harness: HubHarness | undefined;
let agent: FakeAgent | undefined;
let store: UncageStore | undefined;

afterEach(async () => {
  store?.dispose();
  await agent?.stop();
  await harness?.close();
  store = agent = harness = undefined;
});

async function setup(adapters: Parameters<typeof createUncageStore>[1] = {}): Promise<{ h: HubHarness; client: UncageClient; s: UncageStore }> {
  const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000 }));
  agent = new FakeAgent({ baseUrl: h.baseUrl, token: h.machineToken, fetch: h.fetchAs(USER), script, retryMs: 20 });
  await agent.start();
  const client = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });
  const s = (store = createUncageStore(client, adapters));
  return { h, client, s };
}

async function readySession(s: UncageStore, machineId: string): Promise<string> {
  const session = await s.actions.createSession({ machineId, runtime: 'fake', title: 'React test' });
  s.actions.watchSession(session.id);
  await vi.waitFor(() => expect(s.getState().sessions.find((x) => x.id === session.id)?.status).toBe('ready'), { timeout: 5_000 });
  return session.id;
}

const item = <T>(s: UncageStore, sessionId: string, kind: string, id: string) => {
  const live = s.getState().live[sessionId]!;
  return live.items[live.index[`${kind}:${id}`]!] as T | undefined;
};

describe('@uncage/react store against a real hub', () => {
  it('a full turn: settings, attachment upload, send with permission, streaming, approval, completion', { timeout: 30_000 }, async () => {
    const { h, s } = await setup({ storage: memoryStorage() });
    await s.actions.loadMachines();
    expect(s.getState().machines.map((m) => m.id)).toEqual([h.machineId]);
    const sessionId = await readySession(s, h.machineId);
    expect(s.getState().currentSessionId).toBe(sessionId);

    expect(await s.actions.updateSettings(sessionId, { model: 'fake-model' })).toBe(true);
    await vi.waitFor(() => expect(s.getState().sessions.find((x) => x.id === sessionId)?.settings).toEqual({ model: 'fake-model' }));

    s.actions.setDraft(sessionId, 'go');
    s.actions.setPermission(sessionId, 'read');
    await s.actions.addFiles(sessionId, [new File(['hello file'], 'notes.txt', { type: 'text/plain' })]);
    expect(await s.actions.send(sessionId)).toBe(true);
    expect(s.getState().composers[sessionId]).toMatchObject({ draft: '', attachments: [] });

    await vi.waitFor(() => expect(s.getState().live[sessionId]!.items.some((i) => i.kind === 'approval')).toBe(true), { timeout: 5_000 });
    const live = s.getState().live[sessionId]!;
    const runId = live.runOrder[0]!;
    const user = item<UserMessageItem>(s, sessionId, 'user', runId)!;
    expect(user).toMatchObject({ text: 'go', permission: 'read' });
    expect(user.attachments!.map((a) => a.name)).toEqual(['notes.txt']);
    expect(item<AssistantMessageItem>(s, sessionId, 'assistant', `msg_${runId}`)).toMatchObject({ text: '你好，wor', streaming: true });
    expect(item<ToolItem>(s, sessionId, 'tool', `tool_${runId}`)).toMatchObject({ status: 'completed', output: 'a.txt' });
    expect(live.runs[runId]!.state).toBe('running');

    expect(await s.actions.decide(sessionId, `apr_${runId}`, 'allow')).toBe(true);
    await vi.waitFor(() => expect(s.getState().live[sessionId]!.runs[runId]!.state).toBe('completed'), { timeout: 5_000 });
    expect(item<AssistantMessageItem>(s, sessionId, 'assistant', `msg_${runId}`)).toMatchObject({ text: '你好，world 🙂', streaming: false });
    expect(item<ApprovalItem>(s, sessionId, 'approval', `apr_${runId}`)!.state).toBe('allow');
    expect(s.getState().live[sessionId]!.items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'approval']);
    expect(s.getState().live[sessionId]!.connection).toBe('live');
  });

  it('hidden → stream paused, nothing delivered; visible → resumed from the cursor, no duplicates', { timeout: 30_000 }, async () => {
    const vis = fakeVisibility(true);
    const { h, client, s } = await setup({ visibility: vis.adapter });
    const sessionId = await readySession(s, h.machineId);
    const cursorBefore = s.getState().live[sessionId]!.cursor;

    vis.set(false);
    await vi.waitFor(() => expect(s.getState().live[sessionId]!.connection).toBe('paused'));
    const run = await client.startRun(sessionId, { prompt: 'go' });
    await vi.waitFor(async () => expect((await h.store.tx((t) => t.readEvents(sessionId, 0, 100))).some((e) => e.type === 'approval.requested')).toBe(true), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.getState().live[sessionId]!.cursor).toBe(cursorBefore);

    vis.set(true);
    await vi.waitFor(() => expect(item<ApprovalItem>(s, sessionId, 'approval', `apr_${run.id}`)?.state).toBe('pending'), { timeout: 5_000 });
    await client.decide(`apr_${run.id}`, 'allow');
    await vi.waitFor(() => expect(s.getState().live[sessionId]!.runs[run.id]?.state).toBe('completed'), { timeout: 5_000 });
    const msg = item<AssistantMessageItem>(s, sessionId, 'assistant', `msg_${run.id}`)!;
    expect(msg.text).toBe('你好，world 🙂');
    const hubEvents = await h.store.tx((t) => t.readEvents(sessionId, 0, 1000));
    expect(s.getState().live[sessionId]!.cursor).toBe(hubEvents.at(-1)!.seq);
    expect(s.getState().live[sessionId]!.items.filter((i) => i.kind === 'user')).toHaveLength(1);
  });

  it('stop cancels the active run on the hub', { timeout: 30_000 }, async () => {
    const { h, s } = await setup();
    const sessionId = await readySession(s, h.machineId);
    s.actions.setDraft(sessionId, 'go');
    expect(await s.actions.send(sessionId)).toBe(true);
    await vi.waitFor(() => expect(s.getState().live[sessionId]!.items.some((i) => i.kind === 'approval')).toBe(true), { timeout: 5_000 });
    expect(await s.actions.stop(sessionId)).toBe(true);
    const runId = s.getState().live[sessionId]!.runOrder[0]!;
    await vi.waitFor(() => expect(s.getState().live[sessionId]!.runs[runId]!.state).toBe('cancelled'), { timeout: 5_000 });
    expect(item<ApprovalItem>(s, sessionId, 'approval', `apr_${runId}`)!.state).not.toBe('pending');
  });
});
