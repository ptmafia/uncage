import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UncageClientError, type MachineView } from '@uncage/client';
import { DEFAULT_MANIFEST, TICKET_TTL_MS, TICKET_WARNING } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentChat, ConnectHeadless, ConnectMachine, MachineList, PairPage, RuntimeSelector, TICKET_GRACE_MS, UncageProvider } from './index.js';
import { AT, fakeClient, machine, runtime } from './test-fixtures.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
});

const PARAMS = { challenge: 'A'.repeat(43), callback: 'http://127.0.0.1:45678/cb', state: 'st_1' };
const MANIFEST = { ...DEFAULT_MANIFEST, network: { allow: ['api.example.com'] }, shell: 'workspace' as const, tools: ['search_orders'], skills: ['refunds'], maxPermission: 'write' as const };

describe('PairPage', () => {
  it('pair page shows the signed-in account and manifest and redirects to the loopback url', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: MANIFEST, manifestHash: 'h', account: { id: 'u1', label: 'ada@site.test' } });
    f.client.approvePair.mockResolvedValue({ redirect: 'http://127.0.0.1:45678/cb?code=c1&state=st_1' });
    const onRedirect = vi.fn();
    const { container } = render(<PairPage client={f.client} params={PARAMS} switchAccountHref="/logout" onRedirect={onRedirect} />);
    expect(await screen.findByText('Signed in as ada@site.test')).toBeTruthy();
    expect(f.client.pairInfo).toHaveBeenCalledWith(PARAMS);
    expect(screen.getByRole('link', { name: 'Switch account' }).getAttribute('href')).toBe('/logout');
    expect(screen.getAllByText('https://site.test').length).toBeGreaterThan(0);
    const list = within(container.querySelector('.uc-pair-manifest') as HTMLElement);
    expect(list.getByText('Its own workspace folder')).toBeTruthy();
    expect(list.getByText('api.example.com')).toBeTruthy();
    expect(list.getByText('Inside its workspace folder')).toBeTruthy();
    expect(list.getByText('search_orders')).toBeTruthy();
    expect(list.getByText('refunds')).toBeTruthy();
    expect(list.getByText('Edit files')).toBeTruthy();
    const connect = screen.getByRole('button', { name: 'Connect this computer' });
    expect(connect.className).toContain('uc-btn-primary');
    fireEvent.click(connect);
    await waitFor(() => expect(onRedirect).toHaveBeenCalledWith('http://127.0.0.1:45678/cb?code=c1&state=st_1'));
    expect(f.client.approvePair).toHaveBeenCalledWith(PARAMS);
    expect(screen.getByRole('status').textContent).toContain('Finishing on your computer');
  });

  it('pair page falls back to the account id and says what an empty manifest allows', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h', account: { id: 'u1' } });
    const { container } = render(<PairPage client={f.client} params={PARAMS} onRedirect={vi.fn()} />);
    expect(await screen.findByText('Signed in as u1')).toBeTruthy();
    const list = within(container.querySelector('.uc-pair-manifest') as HTMLElement);
    expect(list.getByText('No network access')).toBeTruthy();
    expect(list.getByText('No shell commands')).toBeTruthy();
    expect(list.getAllByText('None')).toHaveLength(2);
    expect(list.getByText('Read only')).toBeTruthy();
  });

  it('pair page shows the hub error for a non-loopback callback', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockRejectedValue(new UncageClientError({ code: 'pair_rejected', message: 'The callback must be http://127.0.0.1:<port>/cb', status: 400, terminal: true }));
    render(<PairPage client={f.client} params={{ ...PARAMS, callback: 'http://evil.test/cb' }} onRedirect={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('The callback must be http://127.0.0.1:<port>/cb');
    expect(screen.queryByRole('button', { name: 'Connect this computer' })).toBeNull();
  });

  it('cancel connects nothing and says how to stop the command', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h', account: { id: 'u1' } });
    const onCancel = vi.fn();
    render(<PairPage client={f.client} params={PARAMS} onRedirect={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(f.client.approvePair).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('Nothing was connected');
  });

  it('a failed approval shows the hub error and keeps the button for a retry', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h', account: { id: 'u1' } });
    f.client.approvePair.mockRejectedValueOnce(new UncageClientError({ code: 'rate_limited', message: 'slow down', status: 429, terminal: false }));
    render(<PairPage client={f.client} params={PARAMS} onRedirect={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect this computer' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Too many requests');
    expect((screen.getByRole('button', { name: 'Connect this computer' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('PairPage safeguards', () => {
  it('no account from the hub: says so instead of dropping the account line', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h' });
    render(<PairPage client={f.client} params={PARAMS} switchAccountHref="/logout" onRedirect={vi.fn()} />);
    const note = await screen.findByText(/didn't say which account you're signed in as/);
    expect(note.closest('[data-unknown]')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Switch account' })).toBeTruthy();
  });

  it('a redirect that is not the loopback callback is not opened', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h', account: { id: 'u1' } });
    f.client.approvePair.mockResolvedValue({ redirect: 'https://evil.test/cb?code=c1&state=st_1' });
    const onRedirect = vi.fn();
    render(<PairPage client={f.client} params={PARAMS} onRedirect={onRedirect} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect this computer' }));
    expect((await screen.findByRole('alert')).textContent).toContain('unexpected address');
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('a double click approves once', async () => {
    const f = fakeClient();
    f.client.pairInfo.mockResolvedValue({ origin: 'https://site.test', manifest: DEFAULT_MANIFEST, manifestHash: 'h', account: { id: 'u1' } });
    f.client.approvePair.mockResolvedValue({ redirect: 'http://127.0.0.1:45678/cb?code=c1&state=st_1' });
    const onRedirect = vi.fn();
    render(<PairPage client={f.client} params={PARAMS} onRedirect={onRedirect} />);
    const button = await screen.findByRole('button', { name: 'Connect this computer' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(onRedirect).toHaveBeenCalledTimes(1));
    expect(f.client.approvePair).toHaveBeenCalledTimes(1);
  });
});

const ticketMachine = (o: Partial<MachineView> = {}): MachineView =>
  machine({ id: 'mach_t', name: 'ci-runner', os: 'linux', ip: '203.0.113.7', connectedVia: 'ticket', createdAt: new Date().toISOString(), runtimes: undefined, ...o });

describe('ConnectHeadless', () => {
  it('ticket shows the warning and command, then the new machine notice; disconnect revokes', async () => {
    const f = fakeClient({ machines: [] });
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    f.client.issueTicket.mockResolvedValue({ ticket: 'uct_x', expiresAt, command: 'uncage connect https://site.test --ticket uct_x', warning: TICKET_WARNING });
    render(<ConnectHeadless client={f.client} pollMs={50} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    expect(await screen.findByText('uncage connect https://site.test --ticket uct_x')).toBeTruthy();
    const warning = screen.getByText(TICKET_WARNING);
    expect(warning.closest('[data-tone="warn"]')).toBeTruthy();
    expect(screen.getByText(/Expires in (10:00|9:5\d)/)).toBeTruthy();
    // Polls until the computer shows up.
    await waitFor(() => expect(f.client.machines.mock.calls.length).toBeGreaterThan(1));
    f.client.machines.mockResolvedValue([ticketMachine()]);
    const notice = await screen.findByRole('status', { name: 'New computer connected' });
    expect(notice.textContent).toContain('ci-runner (Linux · 203.0.113.7) connected just now.');
    // The agent-chosen name is its own element, apart from the hub's OS and IP.
    expect(notice.querySelector('.uc-new-machine-name')!.textContent).toBe('ci-runner');
    expect(notice.textContent).toContain('Not you?');
    // The command is gone once used.
    expect(screen.queryByText('uncage connect https://site.test --ticket uct_x')).toBeNull();
    fireEvent.click(within(notice).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(f.client.revokeMachine).toHaveBeenCalledWith('mach_t'));
    expect((await screen.findByText(/ci-runner was disconnected/)).textContent).toBeTruthy();
  });

  it('a machine that was already there, or one paired from a browser, is not the ticket machine', async () => {
    const f = fakeClient({ machines: [ticketMachine({ id: 'before' })] });
    f.client.issueTicket.mockResolvedValue({ ticket: 'uct_x', expiresAt: new Date(Date.now() + 600_000).toISOString(), command: 'cmd', warning: TICKET_WARNING });
    render(<ConnectHeadless client={f.client} pollMs={30} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    f.client.machines.mockResolvedValue([ticketMachine({ id: 'before' }), ticketMachine({ id: 'browser', connectedVia: 'loopback' })]);
    const calls = f.client.machines.mock.calls.length;
    await waitFor(() => expect(f.client.machines.mock.calls.length).toBeGreaterThan(calls + 2));
    expect(screen.queryByRole('status', { name: 'New computer connected' })).toBeNull();
  });

  /** A ticket as a hub whose clock is `skewMs` ahead of this one issues it now. */
  const skewedTicket = (skewMs: number) => ({
    ticket: 'uct_x',
    expiresAt: new Date(Date.now() + skewMs + TICKET_TTL_MS).toISOString(),
    command: 'cmd',
    warning: TICKET_WARNING,
  });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it('uses the lifetime from the hub timestamps for a shorter ticket', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakeClient({ machines: [] });
    const issuedAt = Date.now() + 60 * 60_000;
    f.client.issueTicket.mockResolvedValue({ ...skewedTicket(0), issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(issuedAt + 5_000).toISOString() });
    render(<ConnectHeadless client={f.client} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('Expires in 0:05');
    await advance(6000);
    expect(screen.queryByText('cmd')).toBeNull();
    expect(screen.getByText(/Checking whether/)).toBeTruthy();
  });

  it('the command expires after the TTL on this clock; it keeps checking for a grace period, then polling stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockResolvedValue(skewedTicket(0));
    render(<ConnectHeadless client={f.client} pollMs={3000} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    expect(screen.getByText(/Expires in (10:00|9:59)/)).toBeTruthy();
    await advance(TICKET_TTL_MS + 1_000);
    // Expired, but an exchange just before the end may still show up.
    expect(screen.getByText(/Checking whether a computer connected just before/)).toBeTruthy();
    expect(screen.queryByText('cmd')).toBeNull();
    let calls = f.client.machines.mock.calls.length;
    await advance(6_000);
    expect(f.client.machines.mock.calls.length).toBeGreaterThan(calls);
    await advance(TICKET_GRACE_MS);
    expect(screen.getByText(/This command expired without being used/)).toBeTruthy();
    calls = f.client.machines.mock.calls.length;
    await advance(10_000);
    expect(f.client.machines.mock.calls.length).toBe(calls);
    fireEvent.click(screen.getByRole('button', { name: 'Create a new command' }));
    await waitFor(() => expect(f.client.issueTicket).toHaveBeenCalledTimes(2));
  });

  it('an exchange the hub accepted just before expiry still shows its notice (grace period)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockResolvedValue(skewedTicket(0));
    render(<ConnectHeadless client={f.client} pollMs={3000} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    // Polls fail right up to the end, so the last in-window poll never saw the computer.
    f.client.machines.mockRejectedValue(new Error('offline'));
    await advance(TICKET_TTL_MS + 1_000);
    expect(screen.getByText(/Checking whether/)).toBeTruthy();
    f.client.machines.mockResolvedValue([ticketMachine({ createdAt: new Date(Date.now() - 2_000).toISOString() })]);
    await advance(3_500);
    const notice = screen.getByRole('status', { name: 'New computer connected' });
    expect(notice.textContent).toContain('connected just now.');
  });

  it('a hub clock far behind this one: the command is usable for the full TTL and the hub-time createdAt counts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const skew = -60 * 60_000; // hub is an hour behind: expiresAt is already in this clock's past
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockResolvedValue(skewedTicket(skew));
    render(<ConnectHeadless client={f.client} pollMs={1000} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    expect(screen.getByText(/Expires in (10:00|9:59)/)).toBeTruthy();
    await advance(5 * 60_000);
    expect(screen.getByText('cmd')).toBeTruthy();
    expect(screen.getByText(/Expires in (5:00|4:59)/)).toBeTruthy();
    // The hub stamps createdAt with its own (behind) clock.
    f.client.machines.mockResolvedValue([ticketMachine({ createdAt: new Date(Date.now() + skew).toISOString() })]);
    await advance(1_500);
    expect(screen.getByRole('status', { name: 'New computer connected' })).toBeTruthy();
  });

  it('a hub clock far ahead of this one: never shows more than the TTL; a machine created before the issue (hub time) is not the ticket one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const skew = 60 * 60_000;
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockResolvedValue(skewedTicket(skew));
    render(<ConnectHeadless client={f.client} pollMs={1000} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    expect(screen.getByText(/Expires in (10:00|9:59)/)).toBeTruthy();
    // Created (hub time) a minute before the hub issued the ticket: an earlier ticket's computer.
    f.client.machines.mockResolvedValue([ticketMachine({ createdAt: new Date(Date.now() + skew - 60_000).toISOString() })]);
    await advance(3_000);
    expect(screen.queryByRole('status', { name: 'New computer connected' })).toBeNull();
    f.client.machines.mockResolvedValue([ticketMachine({ id: 'mach_new', createdAt: new Date(Date.now() + skew).toISOString() })]);
    await advance(1_500);
    expect(screen.getByRole('status', { name: 'New computer connected' })).toBeTruthy();
  });

  it('a refused ticket says why', async () => {
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockRejectedValue(new UncageClientError({ code: 'unauthorized', message: 'no', status: 401, terminal: true }));
    render(<ConnectHeadless client={f.client} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    expect((await screen.findByRole('alert')).textContent).toContain('You are signed out');
  });
});

describe('MachineList', () => {
  const machines = [
    machine({
      id: 'mac_1',
      name: 'Studio Mac',
      os: 'darwin',
      ip: '198.51.100.4',
      connectedVia: 'loopback',
      createdAt: AT,
      grant: { state: 'accepted', version: 1, hash: 'h' },
      runtimes: [
        runtime({ id: 'claude', displayName: 'Claude Code', version: '2.1.4' }),
        runtime({ id: 'codex', displayName: 'Codex', available: false, login: 'missing', reason: 'Codex is not signed in on this computer.', hint: 'Run `codex login`, then reload.' }),
      ],
    }),
    machine({
      id: 'mach_t',
      name: 'ci-runner',
      os: 'linux',
      online: false,
      connectedVia: 'ticket',
      grant: { state: 'pending', version: 2, hash: 'h2' },
      runtimes: [runtime({ id: 'claude', displayName: 'Claude Code', outerSandbox: 'weak' })],
    }),
    machine({ id: 'old', name: 'Old laptop', os: 'win32', runtimes: undefined, grant: { state: 'none', version: null, hash: null } }),
  ];

  it('machine list shows unavailable runtime reason and weaker isolation label', async () => {
    const f = fakeClient({ machines });
    render(<MachineList client={f.client} />);
    const mac = await screen.findByRole('listitem', { name: 'Studio Mac' });
    expect(within(mac).getByText('macOS · 198.51.100.4 · Connected from its browser')).toBeTruthy();
    expect(within(mac).getByText('Online')).toBeTruthy();
    expect(within(mac).getByText('Access confirmed')).toBeTruthy();
    expect(within(mac).getByText('Ready')).toBeTruthy();
    expect(within(mac).getByText('Sign-in needed')).toBeTruthy();
    expect(within(mac).getByText('Codex is not signed in on this computer.')).toBeTruthy();
    expect(within(mac).getByText('Run `codex login`, then reload.')).toBeTruthy();
    expect(within(mac).queryByText('Weaker isolation on this computer')).toBeNull();

    const ci = screen.getByRole('listitem', { name: 'ci-runner' });
    expect(within(ci).getByText('Weaker isolation on this computer')).toBeTruthy();
    expect(within(ci).getByText(/Offline · seen/)).toBeTruthy();
    expect(within(ci).getByText('Linux · Connected with a ticket')).toBeTruthy();
    expect(within(ci).getByText('Waiting for confirmation')).toBeTruthy();
    expect(within(ci).getByText(/uncage sites accept https:\/\/site\.test/)).toBeTruthy();

    const old = screen.getByRole('listitem', { name: 'Old laptop' });
    expect(within(old).getByText('Runtime status unknown')).toBeTruthy();
    expect(within(old).getByText('Not confirmed yet')).toBeTruthy();
  });

  it('a computer paired but whose agent never connected says so (not online, nothing to update)', async () => {
    const f = fakeClient({ machines: [machine({ id: 'fresh', name: 'Fresh box', online: false, awaitingAgent: true, runtimes: undefined, connectedVia: 'ticket' })] });
    render(<MachineList client={f.client} />);
    const item = await screen.findByRole('listitem', { name: 'Fresh box' });
    expect(within(item).getByText('Not connected yet')).toBeTruthy();
    expect(within(item).getByText(/runtimes show here once the Uncage agent on it starts/)).toBeTruthy();
    expect(within(item).queryByText('Runtime status unknown')).toBeNull();
    expect(within(item).queryByText(/Offline/)).toBeNull();
  });

  it('a new client prop gets its own store (the list of the new account)', async () => {
    const a = fakeClient({ machines: [machine({ id: 'a1', name: 'Alpha' })] });
    const b = fakeClient({ machines: [machine({ id: 'b1', name: 'Beta' })] });
    const { rerender } = render(<MachineList client={a.client} />);
    expect(await screen.findByRole('listitem', { name: 'Alpha' })).toBeTruthy();
    rerender(<MachineList client={b.client} />);
    expect(await screen.findByRole('listitem', { name: 'Beta' })).toBeTruthy();
    expect(screen.queryByRole('listitem', { name: 'Alpha' })).toBeNull();
  });

  it('disconnect asks to confirm, then revokes', async () => {
    const f = fakeClient({ machines });
    render(<MachineList client={f.client} />);
    const ci = await screen.findByRole('listitem', { name: 'ci-runner' });
    fireEvent.click(within(ci).getByRole('button', { name: 'Disconnect' }));
    expect(f.client.revokeMachine).not.toHaveBeenCalled();
    const confirm = within(ci).getByRole('group', { name: 'Disconnect ci-runner?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(within(ci).queryByRole('group')).toBeNull();
    fireEvent.click(within(ci).getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(within(within(ci).getByRole('group')).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(f.client.revokeMachine).toHaveBeenCalledWith('mach_t'));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'ci-runner' })).toBeNull());
  });

  it('highlight marks the machine from the notification link; a gone one is said', async () => {
    const f = fakeClient({ machines });
    const { unmount } = render(<MachineList client={f.client} highlight="mach_t" />);
    const ci = await screen.findByRole('listitem', { name: 'ci-runner' });
    expect(ci.getAttribute('data-highlight')).toBe('true');
    expect(screen.getByRole('listitem', { name: 'Studio Mac' }).getAttribute('data-highlight')).toBeNull();
    unmount();
    render(<MachineList client={f.client} highlight="gone" />);
    expect(await screen.findByText('That computer is no longer connected to your account.')).toBeTruthy();
  });

  it('works inside an <UncageProvider> and shares its machines', async () => {
    const f = fakeClient({ machines });
    render(
      <UncageProvider client={f.client}>
        <MachineList />
      </UncageProvider>,
    );
    expect(await screen.findByRole('listitem', { name: 'Studio Mac' })).toBeTruthy();
  });
});

describe('RuntimeSelector', () => {
  it('runtime selector disables an unavailable runtime', async () => {
    const f = fakeClient({
      machines: [machine({ runtimes: [runtime(), runtime({ id: 'codex', displayName: 'Codex', available: false, reason: 'Codex is not installed.', hint: 'npm i -g @openai/codex' })] })],
    });
    const onChange = vi.fn();
    function Probe() {
      return <RuntimeSelector machineId="mac_1" value="claude" onChange={onChange} />;
    }
    render(
      <UncageProvider client={f.client}>
        <MachineList />
        <Probe />
      </UncageProvider>,
    );
    const codex = (await screen.findByRole('radio', { name: /Codex/ })) as HTMLInputElement;
    expect(codex.disabled).toBe(true);
    const help = document.getElementById(codex.getAttribute('aria-describedby')!)!;
    expect(help.textContent).toContain('Codex is not installed.');
    expect(help.textContent).toContain('npm i -g @openai/codex');
    fireEvent.click(codex);
    expect(onChange).not.toHaveBeenCalled();
    expect((screen.getByRole('radio', { name: /Claude Code/ }) as HTMLInputElement).disabled).toBe(false);
  });
});

describe('AgentChat with no computer', () => {
  it('the empty state offers the connect command and the headless ticket', async () => {
    const f = fakeClient({ machines: [], sessions: [] });
    f.client.issueTicket.mockResolvedValue({ ticket: 'uct_x', expiresAt: new Date(Date.now() + 600_000).toISOString(), command: 'uncage connect https://site.test --ticket uct_x', warning: TICKET_WARNING });
    render(<AgentChat client={f.client} />);
    expect(await screen.findByText('uncage connect https://site.test')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Connect your computer' })).toBeTruthy();
    expect(screen.getByText('Connect your computer to start.')).toBeTruthy();
    fireEvent.click(screen.getByText(/no browser/));
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    expect(await screen.findByText('uncage connect https://site.test --ticket uct_x')).toBeTruthy();
  });
});

describe('ConnectMachine', () => {
  it('GET /site failing shows the error with Retry, and Retry loads the command', async () => {
    const f = fakeClient({ machines: [] });
    f.client.siteInfo.mockRejectedValueOnce(new UncageClientError({ code: 'internal', message: 'boom', status: 500, terminal: false }));
    render(
      <UncageProvider client={f.client}>
        <ConnectMachine variant="inline" />
      </UncageProvider>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load the command");
    expect(screen.queryByText('Loading the command…')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('uncage connect https://site.test')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(f.client.siteInfo).toHaveBeenCalledTimes(2);
  });

  it('the header menu opens "Connect another computer…"; a computer that comes online is selected for new sessions', async () => {
    const first = machine({ id: 'mac_1', name: 'Studio Mac' });
    const f = fakeClient({ machines: [first], sessions: [] });
    render(<AgentChat client={f.client} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Computer: Studio Mac/ }));
    fireEvent.click(await screen.findByText('Connect another computer…'));
    const dialog = await screen.findByRole('dialog', { name: 'Connect your computer' });
    expect(await within(dialog).findByText('uncage connect https://site.test')).toBeTruthy();
    expect(within(dialog).getByText('Waiting for your computer…')).toBeTruthy();
    f.client.machines.mockResolvedValue([first, machine({ id: 'mac_2', name: 'New Laptop' })]);
    expect(await within(dialog).findByText('Connected: New Laptop', undefined, { timeout: 8_000 })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: /^Computer: New Laptop/ })).toBeTruthy();
  }, 15_000);
});
