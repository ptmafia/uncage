import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UncageClientError } from '@uncage/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentChat, ApprovalCard, ToolSteps, UncageProvider, UncageUIProvider, type AgentChatProps } from './index.js';
import { AT, caps, ev, fakeClient, machine, runtime, sessionView } from './test-fixtures.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

type Fake = ReturnType<typeof fakeClient>;

const renderChat = (f: Fake, props: Partial<AgentChatProps> = {}) => render(<AgentChat client={f.client} {...props} />);

const textbox = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

/** Opens session `ses_1` and waits until its stream is subscribed. */
async function openSession(f: Fake, props: Partial<AgentChatProps> = {}) {
  renderChat(f, { sessionId: 'ses_1', ...props });
  await waitFor(() => expect(f.sub('ses_1')).toBeDefined());
  await screen.findByRole('heading', { name: 'Fix the build' });
  return f.sub('ses_1')!;
}

describe('AgentChat shell (Kumi)', () => {
  it('shows progress during session creation and clears the readiness timer on unmount', async () => {
    vi.useFakeTimers();
    const f = fakeClient({ sessions: [] });
    let created!: (session: ReturnType<typeof sessionView>) => void;
    f.client.createSession.mockImplementationOnce(() => new Promise((resolve) => { created = resolve; }));
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = renderChat(f, { sessionStartTimeoutMs: 600 });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(0);
    fireEvent.change(textbox(), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(textbox().disabled).toBe(true);
    expect(screen.getByRole('note').textContent).toBe('Creating your session…');
    await act(async () => created(sessionView({ id: 'ses_new', status: 'pending' })));
    expect(screen.getByRole('status').textContent).toContain('Waiting for Studio Mac to start the session');
    unmount();
    await advance(0);
    expect(vi.getTimerCount()).toBe(0);
    await advance(600);
    expect(f.client.startRun).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to web adapters when custom adapters are removed', async () => {
    const f = fakeClient();
    const visibility = { visible: () => true, subscribe: vi.fn(() => vi.fn()) };
    const { rerender } = renderChat(f, { adapters: { visibility }, sessionId: 'ses_1' });
    await screen.findByRole('heading', { name: 'Fix the build' });
    expect(visibility.subscribe).toHaveBeenCalledTimes(1);
    rerender(<AgentChat client={f.client} sessionId="ses_1" />);
    await screen.findByRole('heading', { name: 'Fix the build' });
    expect(visibility.subscribe.mock.results[0]?.value).toHaveBeenCalledTimes(1);
    expect(visibility.subscribe).toHaveBeenCalledTimes(1);
  });

  it('announces a computer awaiting its first connection', async () => {
    const f = fakeClient({ machines: [machine({ online: false, awaitingAgent: true })] });
    renderChat(f, { sessionId: 'ses_1' });
    expect(await screen.findByRole('button', { name: 'Computer: Studio Mac (Not connected yet)' })).toBeTruthy();
  });

  it('identifies the running count as sessions from this visit', async () => {
    const f = fakeClient();
    const sub = await openSession(f);
    act(() => sub.push(ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'Working', permission: 'read' }, 'run_1')));
    await screen.findByText('Working');
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    const chip = await screen.findByRole('button', { name: '1 running from this visit' });
    fireEvent.click(chip);
    expect(screen.getByRole('menuitem', { name: 'Fix the build' })).toBeTruthy();
  });

  it('renders the sidebar, the conversation column and the composer on the warm root', async () => {
    const f = fakeClient();
    const { container } = renderChat(f, { sessionId: 'ses_1' });
    await screen.findByRole('heading', { name: 'Fix the build' });
    const root = container.querySelector('.uc-root.uc-chat')!;
    expect(root.getAttribute('data-theme')).toBe('auto');
    expect(screen.getByRole('complementary', { name: 'Sessions' })).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'Session list' })).getByRole('button', { name: /Fix the build/ }).getAttribute('aria-current')).toBe('page');
    expect(container.querySelector('.uc-dock .uc-composer')).toBeTruthy();
    // The runtime pill names the session's runtime.
    expect(within(screen.getByRole('banner')).getByText('Claude Code')).toBeTruthy();
  });

  it('works inside an existing <UncageProvider> without a client prop', async () => {
    const f = fakeClient();
    render(
      <UncageProvider client={f.client}>
        <AgentChat sessionId="ses_1" />
      </UncageProvider>,
    );
    await screen.findByRole('heading', { name: 'Fix the build' });
  });

  it('renders the user bubble, the assistant answer as Markdown, unboxed tool steps and the run status', async () => {
    const f = fakeClient();
    const sub = await openSession(f);
    act(() =>
      sub.push(
        ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'list files', permission: 'write' }, 'run_1'),
        ev(2, 'run.started', { run: { id: 'run_1', sessionId: 'ses_1' } }, 'run_1'),
        ev(3, 'tool.started', { toolId: 't1', name: 'Bash', title: 'ls -la' }, 'run_1'),
        ev(4, 'tool.completed', { toolId: 't1', output: 'a.txt', durationMs: 1200 }, 'run_1'),
        ev(5, 'message.started', { messageId: 'm1', role: 'assistant' }, 'run_1'),
        ev(6, 'message.delta', { messageId: 'm1', chunkIndex: 0, text: 'Found **one** file.' }, 'run_1'),
        ev(7, 'message.completed', { messageId: 'm1', text: 'Found **one** file.' }, 'run_1'),
        ev(8, 'run.completed', { runId: 'run_1', durationMs: 3000 }, 'run_1'),
      ),
    );
    const log = await screen.findByRole('log', { name: 'Conversation' });
    expect(within(log).getByText('list files').className).toBe('uc-user-bubble');
    expect(within(log).getByText('one').tagName).toBe('STRONG');
    const steps = log.querySelector('.uc-steps')!;
    expect(steps.getAttribute('data-state')).toBe('completed');
    // Collapsed once the run is done; toggling shows the step.
    fireEvent.click(within(steps as HTMLElement).getByRole('button', { name: /1 step/ }));
    expect(within(steps as HTMLElement).getByText('ls -la')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.uc-runstatus')?.textContent).toMatch(/^Done · /));
  });
});

describe('Composer controls', () => {
  it('attach disabled with reason for a runtime without attachments', async () => {
    const f = fakeClient({ machines: [machine({ runtimes: [runtime({ capabilities: caps({ attachments: { images: false, files: false, maxBytes: 0 } }) })] })] });
    await openSession(f);
    const attach = await screen.findByRole('button', { name: 'Attach files' });
    await waitFor(() => expect((attach as HTMLButtonElement).disabled).toBe(true));
    expect(attach.getAttribute('title')).toBe("Claude Code doesn't accept attachments.");
    expect(attach.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(attach.getAttribute('aria-describedby')!)!.textContent).toBe("Claude Code doesn't accept attachments.");
    // A pasted file is not attached either.
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    fireEvent.paste(textbox(), { clipboardData: { files: [file], types: ['Files'] } });
    expect(f.client.uploadFile).not.toHaveBeenCalled();
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();
  });

  it('an image-only runtime refuses other files and files over its size limit, with a caption', async () => {
    const f = fakeClient({ machines: [machine({ runtimes: [runtime({ capabilities: caps({ attachments: { images: true, files: false, maxBytes: 4 } }) })] })] });
    await openSession(f);
    const input = (await screen.findByLabelText('Attach files', { selector: 'input' })) as HTMLInputElement;
    await waitFor(() => expect(input.accept).toBe('image/*'));
    const doc = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const big = new File(['hello'], 'big.png', { type: 'image/png' });
    const ok = new File(['hi'], 'ok.png', { type: 'image/png' });
    await act(async () => fireEvent.change(input, { target: { files: [doc, big, ok] } }));
    expect(screen.getByText('Unsupported file type: notes.txt')).toBeTruthy();
    expect(screen.getByText('File too large (max 4 B): big.png')).toBeTruthy();
    await waitFor(() => expect(f.client.uploadFile).toHaveBeenCalledTimes(1));
    expect(within(screen.getByRole('list', { name: 'Attachments' })).getByText('ok.png')).toBeTruthy();
  });

  it('permission tiers are capped by maxPermission; inexact tiers say "not exact"', async () => {
    const f = fakeClient({ maxPermission: 'write' });
    await openSession(f);
    const trigger = await screen.findByRole('button', { name: 'Permissions: Edit files' });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'Permissions' });
    expect(within(menu).getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual([
      expect.stringContaining('Read only'),
      expect.stringContaining('Edit files'),
    ]);
    cleanup();

    const g = fakeClient({ maxPermission: 'grant' });
    await openSession(g);
    fireEvent.click(await screen.findByRole('button', { name: 'Permissions: Edit files' }));
    const items = within(screen.getByRole('menu', { name: 'Permissions' })).getAllByRole('menuitemradio');
    expect(items).toHaveLength(3);
    expect(within(items[2]!).getByText('not exact')).toBeTruthy();
    expect(within(items[1]!).queryByText('not exact')).toBeNull();
    // Full access asks first; Cancel keeps the tier.
    fireEvent.click(items[2]!);
    const dialog = screen.getByRole('alertdialog', { name: 'Full access' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Edit files' }));
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permissions' })).getAllByRole('menuitemradio')[2]!);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Enable' }));
    expect(await screen.findByRole('button', { name: 'Permissions: Full access' })).toBeTruthy();
    expect(screen.getByText(/Full access is on/)).toBeTruthy();
  });

  it('model and effort menus list what the runtime reports and are hidden when it reports none', async () => {
    const f = fakeClient({ machines: [machine({ runtimes: [runtime({ capabilities: caps({ models: [], efforts: [] }) })] })] });
    await openSession(f);
    await screen.findByRole('button', { name: /^Permissions:/ });
    expect(screen.queryByRole('button', { name: /^Model:/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Effort:/ })).toBeNull();
  });
});

describe('No silent downgrade', () => {
  it('an unavailable runtime is shown disabled with its reason and hint, and cannot be started', async () => {
    const f = fakeClient({
      sessions: [],
      machines: [
        machine({
          runtimes: [
            runtime({ id: 'codex', displayName: 'Codex', available: false, login: 'missing', reason: 'Codex is not signed in', hint: 'Run `codex login`' }),
            runtime(),
          ],
        }),
      ],
    });
    renderChat(f);
    const codex = (await screen.findByRole('radio', { name: /Codex/ })) as HTMLInputElement;
    expect(codex.disabled).toBe(true);
    const help = document.getElementById(codex.getAttribute('aria-describedby')!)!;
    expect(help.textContent).toContain('Codex is not signed in');
    expect(help.textContent).toContain('Run `codex login`');
    expect((screen.getByRole('radio', { name: /Claude Code/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('heading', { name: 'Start a session with Claude Code' })).toBeTruthy();
  });

  it('a session on an unavailable runtime disables the composer with the reason', async () => {
    const f = fakeClient({ machines: [machine({ runtimes: [runtime({ available: false, reason: 'Claude Code needs a login token', hint: 'Run `claude setup-token`' })] })] });
    await openSession(f);
    await waitFor(() => expect(textbox().disabled).toBe(true));
    expect(screen.getByRole('note').textContent).toBe('Claude Code needs a login token Run `claude setup-token`');
  });

  it('weak or no OS sandbox shows "Weaker isolation on this computer"', async () => {
    const f = fakeClient({ machines: [machine({ runtimes: [runtime({ outerSandbox: 'weak' })] })] });
    await openSession(f);
    expect(await within(screen.getByRole('banner')).findByText('Weaker isolation on this computer')).toBeTruthy();
    cleanup();
    const g = fakeClient({ sessions: [], machines: [machine({ runtimes: [runtime({ outerSandbox: 'none' })] })] });
    renderChat(g);
    expect(await screen.findAllByText('Weaker isolation on this computer')).not.toHaveLength(0);
  });

  it('a computer that does not report runtimes shows "Runtime status unknown"', async () => {
    const { runtimes: _r, ...old } = machine();
    void _r;
    const f = fakeClient({ machines: [old] });
    await openSession(f);
    expect(await within(screen.getByRole('banner')).findByText('Runtime status unknown')).toBeTruthy();
    // Not blocked: the agent decides.
    expect(textbox().disabled).toBe(false);
  });
});

describe('ConnectionBanner', () => {
  it('connection banner shows reconnecting and offline with Retry', async () => {
    const f = fakeClient();
    const sub = await openSession(f);
    act(() => sub.state('reconnecting'));
    expect((await screen.findByText(/^Reconnecting…/)).closest('.uc-banner')!.getAttribute('data-tone')).toBe('warn');
    act(() => {
      sub.error(new UncageClientError({ code: 'offline', message: 'Gave up after 10 attempts', terminal: true }));
      sub.state('offline');
    });
    const banner = (await screen.findByText(/^Offline/)).closest('.uc-banner') as HTMLElement;
    expect(banner.getAttribute('data-tone')).toBe('err');
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    expect(sub.sub.reconnect).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText(/^Offline/)).toBeNull());
  });

  it('a refused send keeps the text and says why under the composer', async () => {
    const f = fakeClient();
    f.client.startRun.mockRejectedValueOnce(new UncageClientError({ code: 'session_busy', message: 'busy', status: 409, terminal: true }));
    await openSession(f);
    fireEvent.change(textbox(), { target: { value: 'go' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    expect((await screen.findByText(/This session is busy with a run\./)).closest('.uc-composer-caption')).toBeTruthy();
    expect(textbox().value).toBe('go');
  });

  it('a failed settings change shows a dismissable error', async () => {
    const f = fakeClient();
    f.client.updateSettings.mockRejectedValueOnce(new UncageClientError({ code: 'invalid_request', message: 'Model opus is not offered', status: 400, terminal: true }));
    await openSession(f);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Default' }));
    await act(async () => fireEvent.click(screen.getByRole('menuitemradio', { name: 'Opus' })));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Model opus is not offered');
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('Building blocks', () => {
  it('ApprovalCard: the amber card shows the command and resolves to one line', async () => {
    const f = fakeClient();
    const sub = await openSession(f);
    act(() =>
      sub.push(
        ev(1, 'run.queued', { run: { id: 'run_1', state: 'queued' }, prompt: 'go', permission: 'write' }, 'run_1'),
        ev(2, 'run.started', { run: { id: 'run_1', sessionId: 'ses_1' } }, 'run_1'),
        ev(3, 'approval.requested', { approval: { id: 'apr_1', runId: 'run_1', title: 'Run a command', detail: { command: 'rm -rf build' } } }, 'run_1'),
      ),
    );
    const card = await screen.findByRole('region', { name: 'Needs your OK: Run a command' });
    expect(card.className).toBe('uc-approval');
    expect(within(card).getByText('rm -rf build').tagName).toBe('PRE');
    expect(document.querySelector('.uc-runstatus')!.textContent).toContain('1 waiting for you');
    act(() => sub.push(ev(4, 'approval.resolved', { approval: { id: 'apr_1', state: 'deny' } }, 'run_1')));
    expect((await screen.findByText('Denied — Run a command')).closest('.uc-approval-line')).toBeTruthy();
  });

  it('ToolSteps and ApprovalCard are exported for custom layouts', () => {
    expect(typeof ToolSteps).toBe('function');
    expect(typeof ApprovalCard).toBe('function');
    expect(typeof UncageUIProvider).toBe('function');
  });

  it('new session: the first send creates the session on the chosen computer and runtime, then sends', async () => {
    const f = fakeClient({ sessions: [] });
    renderChat(f);
    await screen.findByRole('heading', { name: 'Start a session with Claude Code' });
    await waitFor(() => expect(textbox().disabled).toBe(false));
    fireEvent.change(textbox(), { target: { value: 'hello' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(f.client.createSession).toHaveBeenCalledWith({ machineId: 'mac_1', runtime: 'claude' }));
    // Pending until the computer confirms: nothing is sent yet, the text stays.
    await waitFor(() => expect(f.sub('ses_new')).toBeDefined());
    expect(f.client.startRun).not.toHaveBeenCalled();
    expect(textbox().value).toBe('hello');
    act(() => f.sub('ses_new')!.push(ev(1, 'session.updated', { session: { id: 'ses_new', status: 'ready' } }, undefined, 'ses_new')));
    await waitFor(() => expect(f.client.startRun).toHaveBeenCalledWith('ses_new', expect.objectContaining({ prompt: 'hello' })));
    await waitFor(() => expect(textbox().value).toBe(''));
  });

  it('new session: a model the hub refuses stops the first send, says why and offers Retry', async () => {
    const f = fakeClient({ sessions: [] });
    f.client.updateSettings.mockRejectedValueOnce(new UncageClientError({ code: 'invalid_request', message: 'Model opus is not offered', status: 400, terminal: true }));
    renderChat(f);
    await screen.findByRole('heading', { name: 'Start a session with Claude Code' });
    await waitFor(() => expect(textbox().disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Opus' }));
    fireEvent.change(textbox(), { target: { value: 'hello' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await waitFor(() => expect(f.sub('ses_new')).toBeDefined());
    act(() => f.sub('ses_new')!.push(ev(1, 'session.updated', { session: { id: 'ses_new', status: 'ready' } }, undefined, 'ses_new')));
    const log = await screen.findByRole('log', { name: 'Conversation' });
    const alert = await within(log).findByRole('alert');
    expect(alert.textContent).toContain("The chosen model or effort couldn't be applied, so your message wasn't sent (Model opus is not offered).");
    expect(f.client.startRun).not.toHaveBeenCalled();
    // Tried once (not again on every store change), then only on Retry.
    expect(f.client.updateSettings).toHaveBeenCalledTimes(1);
    // Retry applies the model again, then sends the same prompt.
    await act(async () => fireEvent.click(within(alert).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(f.client.startRun).toHaveBeenCalledWith('ses_new', expect.objectContaining({ prompt: 'hello' })));
    expect(f.client.updateSettings).toHaveBeenCalledTimes(2);
    expect(f.client.updateSettings).toHaveBeenLastCalledWith('ses_new', { model: 'opus' });
    await waitFor(() => expect(within(log).queryByRole('alert')).toBeNull());
  });

  it('a sessionId of another computer still opens; the sidebar lists sessions by title', async () => {
    const f = fakeClient({ sessions: [sessionView(), sessionView({ id: 'ses_2', title: undefined, createdAt: AT })] });
    renderChat(f, { sessionId: 'ses_1' });
    const nav = await screen.findByRole('navigation', { name: 'Session list' });
    await waitFor(() => expect(within(nav).getAllByRole('button')).toHaveLength(2));
    fireEvent.click(within(nav).getByRole('button', { name: /New session/ }));
    await waitFor(() => expect(f.sub('ses_2')).toBeDefined());
  });
});
