import { defineTool } from '@uncage/hub';
import type { HubEvent } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FakeAgent, type FakeScript } from './fake-agent.js';
import { startHubHarness, type HubHarness } from './hub-harness.js';

const USER = 'u1';
const STREAM_MAX_MS = 300;

type SessionView = { id: string; status: string; lastSeq: number };

/** Parses a finished SSE body into the events it carried (comments and pings are dropped). */
function sseEvents(text: string): Array<{ id: number; event: HubEvent }> {
  const out: Array<{ id: number; event: HubEvent }> = [];
  for (const block of text.split('\n\n')) {
    let id: string | undefined;
    let data: string | undefined;
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (id !== undefined && data !== undefined) out.push({ id: Number(id), event: JSON.parse(data) as HubEvent });
  }
  return out;
}

/**
 * A browser following a session's SSE stream: each window closes at `streamMaxMs` and is resumed
 * with `Last-Event-ID` set to the last seq received. Stops one full window after `done` holds.
 */
async function followSession(fetchFn: typeof fetch, baseUrl: string, sessionId: string, done: (events: HubEvent[]) => boolean) {
  const events: HubEvent[] = [];
  let connections = 0;
  let resumedWithLastEventId = 0;
  let quietWindowsAfterDone = 0;
  const deadline = Date.now() + 15_000;
  while (quietWindowsAfterDone < 1) {
    if (Date.now() > deadline) throw new Error(`SSE never finished; got ${events.map((e) => e.type).join(', ')}`);
    const last = events.at(-1)?.seq;
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    if (last !== undefined) {
      headers['last-event-id'] = String(last);
      resumedWithLastEventId++;
    }
    const wasDone = done(events);
    const res = await fetchFn(`${baseUrl}/api/sessions/${sessionId}/events`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    connections++;
    const got = sseEvents(await res.text());
    for (const { id, event } of got) {
      expect(id).toBe(event.seq);
      events.push(event);
    }
    if (wasDone) quietWindowsAfterDone++;
  }
  return { events, connections, resumedWithLastEventId };
}

const script = (onToolResultHook: () => void): FakeScript => ({
  onStartRun: (cmd) => [
    { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
    { kind: 'event', type: 'message.started', payload: { messageId: 'msg_1', role: 'assistant' } },
    { kind: 'event', type: 'message.delta', payload: { messageId: 'msg_1', chunkIndex: 0, text: 'Echoing ' } },
    { kind: 'event', type: 'approval.requested', payload: { approval: { id: `apr_${cmd.runId}`, runId: cmd.runId, title: 'Call echo?' } } },
  ],
  onDecide: (args, ctx) =>
    args.decision === 'allow'
      ? [{ kind: 'toolCall', toolCallId: 'tc_1', name: 'echo', input: { text: 'hello' } }]
      : [{ kind: 'event', type: 'run.failed', payload: { runId: ctx.runId, error: { code: 'internal', message: 'denied' } } }],
  onToolResult: (args, ctx) => {
    onToolResultHook();
    return [
      { kind: 'event', type: 'tool.started', payload: { toolId: args.toolCallId, name: 'echo' } },
      { kind: 'event', type: 'tool.completed', payload: { toolId: args.toolCallId, output: JSON.stringify(args.result) } },
      { kind: 'event', type: 'message.completed', payload: { messageId: 'msg_1', text: 'Echoing hello' } },
      // Everything above is POSTed now (its response is dropped); run.completed goes in the next POST.
      'flush',
      { kind: 'event', type: 'run.completed', payload: { runId: ctx.runId, durationMs: 5 } },
    ];
  },
});

const EXPECTED_TYPES = [
  'session.created',
  'session.updated',
  'run.queued',
  'run.started',
  'message.started',
  'message.delta',
  'approval.requested',
  'approval.resolved',
  'tool.started',
  'tool.completed',
  'message.completed',
  'run.completed',
];

describe.each(['memory', 'poll'] as const)('kernel golden path across two nodes (bus: %s)', (bus) => {
  let harness: HubHarness | undefined;
  let agent: FakeAgent | undefined;
  afterEach(async () => {
    await agent?.stop();
    await harness?.close();
    agent = harness = undefined;
  });

  it('session ready, cross-node decision, exactly-once tool call, overlapping re-POST, contiguous SSE', { timeout: 30_000 }, async () => {
    const echo = vi.fn(async (input: { text: string }) => ({ echoed: input.text }));
    harness = await startHubHarness({
      nodes: 2,
      bus,
      user: USER,
      tools: [defineTool({ name: 'echo', description: 'Echoes text', input: z.object({ text: z.string() }), handler: echo })],
      pollIntervalMs: 50,
      longPollMs: 2_000,
      streamMaxMs: STREAM_MAX_MS,
    });
    const h = harness;
    const browser = h.fetchAs(USER, 1);

    // The agent talks to node 0 only; the browser talks to node 1 only.
    const fake: FakeAgent = (agent = new FakeAgent({
      baseUrl: h.baseUrl,
      token: h.machineToken,
      fetch: h.fetchAs(USER, 0),
      script: script(() => fake.dropNextReportResponse()),
    }));
    await fake.start();

    // Create a session on node 1 → the agent (node 0) answers createSession → ready.
    const created = await browser(`${h.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: h.machineId, runtime: 'fake' }),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: SessionView };
    await vi.waitFor(
      async () => {
        const res = await browser(`${h.baseUrl}/api/sessions`);
        const { sessions } = (await res.json()) as { sessions: SessionView[] };
        expect(sessions.find((s) => s.id === session.id)?.status).toBe('ready');
      },
      { timeout: 5_000, interval: 20 },
    );

    // The browser follows the session's events on node 1 for the whole run.
    const following = followSession(browser, h.baseUrl, session.id, (evs) => evs.some((e) => e.type === 'run.completed'));
    // Awaited below; if an assertion fails first, its rejection must not surface as unhandled.
    following.catch(() => undefined);

    const started = await browser(`${h.baseUrl}/api/sessions/${session.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'echo hello', idempotencyKey: 'k1' }),
    });
    expect(started.status).toBe(202);
    const { run } = (await started.json()) as { run: { id: string } };

    // The approval appears (via node 0's ingest); decide it on node 1.
    const approvalId = `apr_${run.id}`;
    await vi.waitFor(
      async () => {
        const a = await h.store.tx((t) => t.getApproval(h.machineId, approvalId));
        expect(a).not.toBeNull();
      },
      { timeout: 5_000, interval: 20 },
    );
    const decided = await browser(`${h.baseUrl}/api/approvals/${approvalId}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    expect(decided.status).toBe(200);

    const { events, connections, resumedWithLastEventId } = await following;

    // The decision made on node 1 reached the agent polling node 0.
    expect(fake.commands.filter((c) => c.op === 'decide')).toEqual([
      expect.objectContaining({ args: { approvalId, decision: 'allow' } }),
    ]);
    // The site tool ran exactly once and the agent got exactly one toolResult.
    expect(echo).toHaveBeenCalledTimes(1);
    expect(echo.mock.calls[0]![0]).toEqual({ text: 'hello' });
    const toolResults = fake.commands.filter((c) => c.op === 'toolResult');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.args).toEqual({ toolCallId: 'tc_1', ok: true, result: { echoed: 'hello' } });

    // The dropped response made the next POST overlap: it re-sent reports the hub had already applied.
    const droppedAt = fake.posts.findIndex((p) => p.responseDropped);
    expect(droppedAt).toBeGreaterThanOrEqual(0);
    const dropped = fake.posts[droppedAt]!;
    const next = fake.posts[droppedAt + 1]!;
    expect(next.from).toBe(dropped.from);
    expect(next.firstSeq).toBe(dropped.firstSeq);
    expect(next.lastSeq).toBe(dropped.lastSeq + 1);
    expect(next.cursor).toBe(next.lastSeq);
    expect(fake.errors).toEqual([]);

    // The run ended completed (the hub's record, not just the event).
    const stored = await h.store.tx(async (t) => ({
      run: await t.getRun(run.id),
      session: await t.getSession(session.id),
      events: await t.readEvents(session.id, 0, 1000),
    }));
    expect(stored.run?.state).toBe('completed');

    // SSE: resumed at least once via Last-Event-ID; seqs 1..N contiguous, each event exactly once,
    // N = the session's stored event count.
    expect(connections).toBeGreaterThanOrEqual(2);
    expect(resumedWithLastEventId).toBeGreaterThanOrEqual(1);
    const n = stored.events.length;
    expect(n).toBe(stored.session!.lastSeq);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(events).toEqual(stored.events);
    expect(events.map((e) => e.type)).toEqual(EXPECTED_TYPES);
    for (const e of events.filter((e) => e.type.startsWith('run.'))) expect(e.runId).toBe(run.id);

    // stop() aborts the in-flight long-poll cleanly (no error recorded).
    await fake.stop();
    expect(fake.errors).toEqual([]);
  });
});

describe('FakeAgent', () => {
  it('resyncs from details.cursor after a 409 gap and re-sends', async () => {
    const h = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 500 });
    const fake = new FakeAgent({ baseUrl: h.baseUrl, token: h.machineToken, fetch: h.fetchAs(USER), script: { onStartRun: () => [] } });
    try {
      await fake.start();
      // Pretend the agent believes the hub confirmed more than it did: its next POST leaves a gap.
      fake.reportCursor = 5;
      const browser = h.fetchAs(USER);
      const created = await browser(`${h.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: h.machineId, runtime: 'fake' }),
      });
      const { session } = (await created.json()) as { session: SessionView };
      await vi.waitFor(async () => expect((await h.store.tx((t) => t.getSession(session.id)))?.status).toBe('ready'), {
        timeout: 5_000,
        interval: 20,
      });
      expect(fake.posts.map((p) => [p.from, p.status])).toEqual([
        [5, 409],
        [0, 200],
      ]);
      expect(fake.reportCursor).toBe(1);
      await fake.stop();
      expect(fake.errors).toEqual([]);
    } finally {
      await fake.stop();
      await h.close();
    }
  });
});
