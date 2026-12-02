import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createUncageClient, type UncageClient } from '@uncage/client';
import { FakeAgent, startHubHarness, type FakeScript, type HubHarness } from '@uncage/testkit';
import { DEFAULT_MANIFEST, type FileRef } from '@uncage/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentChat } from './index.js';
import { caps } from './test-fixtures.js';

/**
 * `<AgentChat>` against a real in-process `@uncage/hub` (PGlite store) and a scripted agent from
 * `@uncage/testkit`, as `@uncage/react`'s store tests run. Every control goes through the hub.
 */

const USER = 'u1';
const TIMEOUT = { timeout: 8_000 };

/** What the next run of the script does (tests change it before sending). */
let spilled: FileRef | undefined;
/** How many of the next `createSession` commands the agent refuses. */
let refuseSessions = 0;

const script: FakeScript = {
  onCreateSession: (cmd) =>
    refuseSessions > 0 && refuseSessions--
      ? [{ kind: 'commandResult', commandId: cmd.commandId, ok: false, error: { code: 'runtime_unavailable', message: 'Fake Agent is signed out' } }]
      : [{ kind: 'commandResult', commandId: cmd.commandId, ok: true }],
  onStartRun: (cmd) => {
    const m = `msg_${cmd.runId}`;
    if (cmd.prompt === 'spill') {
      return [
        { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
        { kind: 'event', type: 'tool.started', payload: { toolId: `tool_${cmd.runId}`, name: 'Bash', title: 'cat big.log' } },
        {
          kind: 'event',
          type: 'tool.completed',
          payload: { toolId: `tool_${cmd.runId}`, output: 'line 1…', spilled: [{ field: 'output', file: spilled }] },
        },
        { kind: 'event', type: 'run.completed', payload: { runId: cmd.runId, durationMs: 5 } },
      ];
    }
    if (cmd.prompt === 'long answer') {
      return [
        { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
        // A spilled tool input is not output: no "Full output" link for it.
        { kind: 'event', type: 'tool.started', payload: { toolId: `tool_${cmd.runId}`, name: 'Write', title: 'write big.txt', input: 'in…', spilled: [{ field: 'input', file: spilled }] } },
        { kind: 'event', type: 'tool.completed', payload: { toolId: `tool_${cmd.runId}`, output: 'ok' } },
        { kind: 'event', type: 'message.started', payload: { messageId: m, role: 'assistant' } },
        { kind: 'event', type: 'message.completed', payload: { messageId: m, text: 'The first part of a long answer', spilled: [{ field: 'text', file: spilled }] } },
        { kind: 'event', type: 'run.completed', payload: { runId: cmd.runId, durationMs: 5 } },
      ];
    }
    if (cmd.prompt === 'quick') {
      return [
        { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
        { kind: 'event', type: 'message.started', payload: { messageId: m, role: 'assistant' } },
        { kind: 'event', type: 'message.completed', payload: { messageId: m, text: 'ok' } },
        { kind: 'event', type: 'run.completed', payload: { runId: cmd.runId, durationMs: 1 } },
      ];
    }
    return [
      { kind: 'event', type: 'run.started', payload: { run: { id: cmd.runId, sessionId: cmd.sessionId, prompt: cmd.prompt } } },
      { kind: 'event', type: 'message.started', payload: { messageId: m, role: 'assistant' } },
      { kind: 'event', type: 'message.delta', payload: { messageId: m, chunkIndex: 0, text: 'Hello ' } },
      'flush',
      { kind: 'event', type: 'message.delta', payload: { messageId: m, chunkIndex: 1, text: 'from the ' } },
      'flush',
      { kind: 'event', type: 'tool.started', payload: { toolId: `tool_${cmd.runId}`, name: 'Bash', title: 'npm test' } },
      { kind: 'event', type: 'approval.requested', payload: { approval: { id: `apr_${cmd.runId}`, runId: cmd.runId, title: 'Run npm test', detail: { command: 'npm test' } } } },
    ];
  },
  onDecide: (args, ctx) => [
    { kind: 'event', type: 'tool.completed', payload: { toolId: `tool_${ctx.runId}`, output: 'passed' } },
    { kind: 'event', type: 'message.delta', payload: { messageId: `msg_${ctx.runId}`, chunkIndex: 2, text: 'agent.' } },
    { kind: 'event', type: 'message.completed', payload: { messageId: `msg_${ctx.runId}`, text: args.decision === 'allow' ? 'Hello from the agent.' : 'Denied.' } },
    { kind: 'event', type: 'run.completed', payload: { runId: ctx.runId, durationMs: 1 } },
  ],
};

let harness: HubHarness | undefined;
let agent: FakeAgent | undefined;

afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  await agent?.stop();
  await harness?.close();
  agent = harness = undefined;
  spilled = undefined;
  refuseSessions = 0;
});

const RUNTIME = {
  id: 'fake',
  displayName: 'Fake Agent',
  available: true,
  login: 'ok',
  outerSandbox: 'seatbelt',
  capabilities: caps({
    models: [
      { id: 'fake-fast', label: 'Fast' },
      { id: 'fake-smart', label: 'Smart' },
    ],
    efforts: ['low', 'high'],
  }),
};

/** Starts the computer's agent (again: a new process on the same machine token). */
async function startAgent(h: HubHarness, runtimes: unknown[] = [RUNTIME]): Promise<FakeAgent> {
  const a = (agent = new FakeAgent({ baseUrl: h.baseUrl, token: h.machineToken, fetch: h.fetchAs(USER), script, retryMs: 20, runtimes }));
  await a.start();
  return a;
}

async function setup(o: { runtimes?: unknown[] } = {}): Promise<{ h: HubHarness; client: UncageClient; a: FakeAgent }> {
  const h = (harness = await startHubHarness({ user: USER, pollIntervalMs: 20, longPollMs: 2_000, capabilities: { ...DEFAULT_MANIFEST, maxPermission: 'grant' } }));
  const a = await startAgent(h, o.runtimes);
  const client = createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) });
  return { h, client, a };
}

const textbox = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

/** Starts a new session from the empty state with `text` and waits for its run to start. */
async function startSession(client: UncageClient, text: string): Promise<string> {
  render(<AgentChat client={client} />);
  await screen.findByRole('heading', { name: 'Start a session with Fake Agent' }, TIMEOUT);
  await waitFor(() => expect(textbox().disabled).toBe(false), TIMEOUT);
  fireEvent.change(textbox(), { target: { value: text } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
  const log = await screen.findByRole('log', { name: 'Conversation' }, TIMEOUT);
  await within(log).findByText(text, undefined, TIMEOUT);
  const [session] = await client.listSessions();
  return session!.id;
}

describe('<AgentChat> against a real hub and agent', () => {
  it('streams assistant text', { timeout: 30_000 }, async () => {
    const { client } = await setup();
    await startSession(client, 'hi');
    const log = screen.getByRole('log', { name: 'Conversation' });
    // The streamed deltas render before the run finishes (it waits on the approval).
    await waitFor(() => expect(log.querySelector('.uc-assistant .uc-prose')?.textContent).toBe('Hello from the'), TIMEOUT);
    expect(log.querySelector('.uc-assistant .uc-avatar')!.className).toContain('uc-breathe');
    expect(within(log).getByText('Fake Agent')).toBeTruthy();
  });

  it('approval card allow sends decide and card resolves', { timeout: 30_000 }, async () => {
    const { client, h } = await setup();
    const sessionId = await startSession(client, 'hi');
    const card = await screen.findByRole('region', { name: 'Needs your OK: Run npm test' }, TIMEOUT);
    expect(within(card).getByText('npm test').tagName).toBe('PRE');
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: 'Allow once' })));
    await screen.findByText('Allowed', undefined, TIMEOUT);
    expect(screen.queryByRole('region', { name: /Needs your OK/ })).toBeNull();
    const log = screen.getByRole('log', { name: 'Conversation' });
    await waitFor(() => expect(log.querySelector('.uc-assistant .uc-prose')?.textContent).toBe('Hello from the agent.'), TIMEOUT);
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);
    const events = await h.store.tx((t) => t.readEvents(sessionId, 0, 100));
    expect(events.find((e) => e.type === 'approval.resolved')?.payload).toMatchObject({ approval: { id: expect.stringMatching(/^apr_/), state: 'allow' } });
  });

  it('stop cancels the run', { timeout: 30_000 }, async () => {
    const { client, h } = await setup();
    const sessionId = await startSession(client, 'hi');
    await screen.findByRole('region', { name: /Needs your OK/ }, TIMEOUT);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop' })));
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toBe('Stopped — you cancelled this run.'), TIMEOUT);
    // The undecided approval collapses; Send is back.
    expect(screen.queryByRole('region', { name: /Needs your OK/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    const runs = await h.store.tx((t) => t.readEvents(sessionId, 0, 100));
    expect(runs.some((e) => e.type === 'run.cancelled')).toBe(true);
  });

  it('model/effort/permission controls change settings and the next run', { timeout: 30_000 }, async () => {
    const { client, a } = await setup();
    const sessionId = await startSession(client, 'quick');
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);

    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    await act(async () => fireEvent.click(screen.getByRole('menuitemradio', { name: 'Smart' })));
    await screen.findByRole('button', { name: 'Model: Smart' }, TIMEOUT);

    fireEvent.click(screen.getByRole('button', { name: 'Effort: Default' }));
    await act(async () => fireEvent.click(screen.getByRole('menuitemradio', { name: 'High' })));
    await screen.findByRole('button', { name: 'Effort: High' }, TIMEOUT);

    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Edit files' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Read only' }));
    await screen.findByRole('button', { name: 'Permissions: Read only' });

    const [view] = await client.listSessions();
    expect(view!.settings).toEqual({ model: 'fake-smart', effort: 'high' });

    fireEvent.change(textbox(), { target: { value: 'quick' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(2), TIMEOUT);
    const args = a.commands.filter((c) => c.op === 'startRun')[1]!.args as { sessionId: string; permission: string; settings: Record<string, unknown> };
    expect(args).toMatchObject({ sessionId, permission: 'read', settings: { model: 'fake-smart', effort: 'high' } });

    // Clearing goes back to the runtime's default.
    fireEvent.click(screen.getByRole('button', { name: 'Model: Smart' }));
    await act(async () => fireEvent.click(screen.getByRole('menuitemradio', { name: 'Default' })));
    await screen.findByRole('button', { name: 'Model: Default' }, TIMEOUT);
    expect((await client.listSessions())[0]!.settings).toEqual({ effort: 'high' });
  });

  it('attach uploads and shows the chip; send includes it', { timeout: 30_000 }, async () => {
    const { client, a, h } = await setup();
    const sessionId = await startSession(client, 'quick');
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);

    const input = screen.getByLabelText('Attach files', { selector: 'input' }) as HTMLInputElement;
    const file = new File(['hello attachment'], 'notes.txt', { type: 'text/plain' });
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    const list = screen.getByRole('list', { name: 'Attachments' });
    const chip = within(list).getByText('notes.txt').closest('li')!;
    await waitFor(() => expect(chip.getAttribute('data-status')).toBe('ready'), TIMEOUT);
    expect(chip.getAttribute('aria-label')).toBe('notes.txt, 16 B');

    fireEvent.change(textbox(), { target: { value: 'quick' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(2), TIMEOUT);
    const args = a.commands.filter((c) => c.op === 'startRun')[1]!.args as { attachments: Array<{ name: string; bytes: number; fileId: string }> };
    expect(args.attachments).toEqual([expect.objectContaining({ name: 'notes.txt', bytes: 16 })]);
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();

    // The sent message shows its file chip; the file is the uploaded bytes.
    const log = screen.getByRole('log', { name: 'Conversation' });
    await waitFor(() => expect(within(log).getAllByText('notes.txt')).toHaveLength(1), TIMEOUT);
    const res = await h.fetchAs(USER)(client.fileUrl(args.attachments[0]!.fileId));
    expect(await res.text()).toBe('hello attachment');
    void sessionId;
  });

  it('spilled output shows a download link', { timeout: 30_000 }, async () => {
    const { client, a, h } = await setup();
    const sessionId = await startSession(client, 'quick');
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);
    const big = new TextEncoder().encode('z'.repeat(3 * 1024 * 1024 + 200));
    spilled = await a.uploadFile({ fileId: 'fil_spill1', sessionId, name: 'output.txt', mediaType: 'text/plain', data: big });

    fireEvent.change(textbox(), { target: { value: 'spill' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    const log = screen.getByRole('log', { name: 'Conversation' });
    await waitFor(() => expect(log.querySelectorAll('.uc-steps[data-state="completed"]')).toHaveLength(1), TIMEOUT);
    const steps = log.querySelector('.uc-steps') as HTMLElement;
    fireEvent.click(within(steps).getByRole('button', { name: /1 step/ }));
    const link = within(steps).getByRole('link', { name: 'Full output (3.0 MB)' }) as HTMLAnchorElement;
    expect(link.href).toBe(client.fileUrl('fil_spill1'));
    expect(link.hasAttribute('download')).toBe(true);
    const res = await h.fetchAs(USER)(link.href);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
    expect((await res.arrayBuffer()).byteLength).toBe(big.byteLength);
  });

  it('a new session takes the file, model, effort and tier chosen before it existed', { timeout: 30_000 }, async () => {
    const { client, a } = await setup();
    render(<AgentChat client={client} />);
    await screen.findByRole('heading', { name: 'Start a session with Fake Agent' }, TIMEOUT);
    await waitFor(() => expect(textbox().disabled).toBe(false), TIMEOUT);
    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Fast' }));
    fireEvent.click(screen.getByRole('button', { name: 'Effort: Default' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }));
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Edit files' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Read only' }));
    const input = screen.getByLabelText('Attach files', { selector: 'input' }) as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { files: [new File(['abc'], 'spec.md', { type: 'text/markdown' })] } }));
    expect(within(screen.getByRole('list', { name: 'Attachments' })).getByText('spec.md')).toBeTruthy();
    fireEvent.change(textbox(), { target: { value: 'quick' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(1), TIMEOUT);
    const args = a.commands.find((c) => c.op === 'startRun')!.args as { permission: string; settings: Record<string, unknown>; attachments: Array<{ name: string }> };
    expect(args.permission).toBe('read');
    expect(args.settings).toEqual({ model: 'fake-fast', effort: 'low' });
    expect(args.attachments.map((x) => x.name)).toEqual(['spec.md']);
    await screen.findByRole('button', { name: 'Model: Fast' }, TIMEOUT);
  });

  /** Picks Fast / Low / Read only and attaches spec.md in the new-session composer, then sends "quick". */
  async function sendFirst() {
    await screen.findByRole('heading', { name: 'Start a session with Fake Agent' }, TIMEOUT);
    await waitFor(() => expect(textbox().disabled).toBe(false), TIMEOUT);
    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Fast' }));
    fireEvent.click(screen.getByRole('button', { name: 'Effort: Default' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }));
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Edit files' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Read only' }));
    const input = screen.getByLabelText('Attach files', { selector: 'input' }) as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { files: [new File(['abc'], 'spec.md', { type: 'text/markdown' })] } }));
    fireEvent.change(textbox(), { target: { value: 'quick' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
  }

  const firstRunArgs = (a: FakeAgent) =>
    a.commands.find((c) => c.op === 'startRun')!.args as { sessionId: string; prompt: string; permission: string; settings: Record<string, unknown>; attachments: Array<{ name: string }> };

  it('a new session its computer never confirms: waiting, then not sent with Retry; Retry once the agent is back sends with the chosen settings', { timeout: 30_000 }, async () => {
    const { client, h, a } = await setup();
    render(<AgentChat client={client} sessionStartTimeoutMs={1_500} />);
    await screen.findByRole('heading', { name: 'Start a session with Fake Agent' }, TIMEOUT);
    // The agent goes away; the hub still counts the computer online for a while.
    await a.stop();
    await sendFirst();

    const log = await screen.findByRole('log', { name: 'Conversation' }, TIMEOUT);
    expect(within(log).getByRole('status').textContent).toBe('Waiting for fake-agent to start the session…');
    // The composer keeps the prompt (and the file) while it waits; nothing is sent.
    expect(textbox().value).toBe('quick');

    const alert = await within(log).findByRole('alert', undefined, TIMEOUT);
    expect(alert.textContent).toContain("fake-agent hasn't started the session yet, so your message wasn't sent.");
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy();
    const [pending] = await client.listSessions();
    expect(pending!.status).toBe('pending');
    expect(pending!.settings ?? {}).toEqual({});

    // The agent comes back and confirms the session: the chosen model / effort are applied at once.
    const back = await startAgent(h);
    await waitFor(async () => expect((await client.listSessions())[0]!.settings).toEqual({ model: 'fake-fast', effort: 'low' }), TIMEOUT);
    await waitFor(() => expect(within(log).getByRole('alert').textContent).toContain('fake-agent has started the session now.'), TIMEOUT);
    await screen.findByRole('button', { name: 'Model: Fast' }, TIMEOUT);
    expect(back.commands.some((c) => c.op === 'startRun')).toBe(false);

    await act(async () => fireEvent.click(within(log).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(back.commands.filter((c) => c.op === 'startRun')).toHaveLength(1), TIMEOUT);
    expect(firstRunArgs(back)).toMatchObject({ sessionId: pending!.id, prompt: 'quick', permission: 'read', settings: { model: 'fake-fast', effort: 'low' } });
    expect(firstRunArgs(back).attachments.map((x) => x.name)).toEqual(['spec.md']);
    await waitFor(() => expect(within(log).queryByRole('alert')).toBeNull(), TIMEOUT);
    await waitFor(() => expect(textbox().value).toBe(''), TIMEOUT);
  });

  it('a new session its computer refuses: not sent with Retry; Retry starts a new session with the same message and settings', { timeout: 30_000 }, async () => {
    const { client, a } = await setup();
    refuseSessions = 1;
    render(<AgentChat client={client} />);
    await sendFirst();
    const log = await screen.findByRole('log', { name: 'Conversation' }, TIMEOUT);
    const alert = await within(log).findByRole('alert', undefined, TIMEOUT);
    expect(alert.textContent).toContain("fake-agent couldn't start the session, so your message wasn't sent.");
    expect(a.commands.some((c) => c.op === 'startRun')).toBe(false);

    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(1), TIMEOUT);
    const sessions = await client.listSessions();
    expect(sessions.map((x) => x.status).sort()).toEqual(['failed', 'ready']);
    const fresh = sessions.find((x) => x.status === 'ready')!;
    expect(firstRunArgs(a)).toMatchObject({ sessionId: fresh.id, prompt: 'quick', permission: 'read', settings: { model: 'fake-fast', effort: 'low' } });
    expect(firstRunArgs(a).attachments.map((x) => x.name)).toEqual(['spec.md']);
    const newLog = screen.getByRole('log', { name: 'Conversation' });
    await within(newLog).findByText('quick', undefined, TIMEOUT);
    expect(within(newLog).queryByRole('alert')).toBeNull();
  });

  it('a spilled answer shows its preview and a download link for the whole text', { timeout: 30_000 }, async () => {
    const { client, a, h } = await setup();
    const sessionId = await startSession(client, 'quick');
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);
    const big = new TextEncoder().encode('y'.repeat(300 * 1024));
    spilled = await a.uploadFile({ fileId: 'fil_answer1', sessionId, name: 'message-text.md', mediaType: 'text/markdown', data: big });

    fireEvent.change(textbox(), { target: { value: 'long answer' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    const log = screen.getByRole('log', { name: 'Conversation' });
    const answer = (await within(log).findByText('The first part of a long answer', undefined, TIMEOUT)).closest('.uc-assistant') as HTMLElement;
    const link = within(answer).getByRole('link', { name: 'Full output (300.0 KB)' }) as HTMLAnchorElement;
    expect(link.href).toBe(client.fileUrl('fil_answer1'));
    expect(link.hasAttribute('download')).toBe(true);
    expect((await (await h.fetchAs(USER)(link.href)).arrayBuffer()).byteLength).toBe(big.byteLength);

    const steps = log.querySelectorAll('.uc-steps');
    const last = steps[steps.length - 1] as HTMLElement;
    fireEvent.click(within(last).getByRole('button', { name: /1 step/ }));
    expect(within(last).queryByRole('link')).toBeNull();
  });

  it('Retry of a refused session whose new session cannot be created keeps the message, files and Retry', { timeout: 30_000 }, async () => {
    const { h, a } = await setup();
    let failCreate = false;
    const base = h.fetchAs(USER);
    const client = createUncageClient({
      baseUrl: h.baseUrl,
      fetch: (input, init) => {
        const req = new Request(input, init);
        if (failCreate && req.method === 'POST' && new URL(req.url).pathname.endsWith('/api/sessions')) {
          return Promise.resolve(new Response(JSON.stringify({ error: { code: 'internal', message: 'boom' } }), { status: 500, headers: { 'content-type': 'application/json' } }));
        }
        return base(req);
      },
    });
    refuseSessions = 1;
    render(<AgentChat client={client} />);
    await sendFirst();
    const log = await screen.findByRole('log', { name: 'Conversation' }, TIMEOUT);
    const alert = await within(log).findByRole('alert', undefined, TIMEOUT);
    expect(alert.textContent).toContain("fake-agent couldn't start the session, so your message wasn't sent.");

    // Retry: the new session cannot be created. Nothing of the first send may be lost.
    failCreate = true;
    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(within(log).getByRole('alert').textContent).toContain('Something went wrong on the server.'), TIMEOUT);
    expect(within(log).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(textbox().value).toBe('quick');
    expect(screen.getByText('spec.md')).toBeTruthy();
    expect((await client.listSessions()).map((x) => x.status)).toEqual(['failed']);

    // Retry again once the site answers: the same message, settings and file go out on a new session.
    failCreate = false;
    await act(async () => fireEvent.click(within(log).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(1), TIMEOUT);
    const fresh = (await client.listSessions()).find((x) => x.status === 'ready')!;
    expect(firstRunArgs(a)).toMatchObject({ sessionId: fresh.id, prompt: 'quick', permission: 'read', settings: { model: 'fake-fast', effort: 'low' } });
    expect(firstRunArgs(a).attachments.map((x) => x.name)).toEqual(['spec.md']);
  });

  it('drop and paste attach files that upload and go with the next run', { timeout: 30_000 }, async () => {
    const { client, a, h } = await setup();
    await startSession(client, 'quick');
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done/), TIMEOUT);

    const box = document.querySelector('.uc-composer') as HTMLElement;
    const dropped = new File(['dropped bytes'], 'drop.txt', { type: 'text/plain' });
    await act(async () => fireEvent.drop(box, { dataTransfer: { types: ['Files'], files: [dropped] } }));
    const shot = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    await act(async () => fireEvent.paste(textbox(), { clipboardData: { files: [shot], types: ['Files'], getData: () => '' } }));

    const list = screen.getByRole('list', { name: 'Attachments' });
    for (const name of ['drop.txt', 'shot.png']) {
      const chip = within(list).getByText(name).closest('li')!;
      await waitFor(() => expect(chip.getAttribute('data-status')).toBe('ready'), TIMEOUT);
    }
    fireEvent.change(textbox(), { target: { value: 'quick' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(a.commands.filter((c) => c.op === 'startRun')).toHaveLength(2), TIMEOUT);
    const args = a.commands.filter((c) => c.op === 'startRun')[1]!.args as { attachments: Array<{ name: string; fileId: string }> };
    expect(args.attachments.map((x) => x.name)).toEqual(['drop.txt', 'shot.png']);
    const res = await h.fetchAs(USER)(client.fileUrl(args.attachments[0]!.fileId));
    expect(await res.text()).toBe('dropped bytes');
  });
});
