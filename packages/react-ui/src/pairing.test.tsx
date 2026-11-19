import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UncageClientError, type MachineView } from '@uncage/client';
import { DEFAULT_MANIFEST, TICKET_WARNING } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentChat, ConnectHeadless, MachineList, PairPage, RuntimeSelector, UncageProvider } from './index.js';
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
    expect(notice.textContent).toContain('ci-runner · Linux · 203.0.113.7 connected just now.');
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

  it('the command expires: polling stops and a new one can be created', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const f = fakeClient({ machines: [] });
    f.client.issueTicket.mockResolvedValue({ ticket: 'uct_x', expiresAt: new Date(Date.now() + 5_000).toISOString(), command: 'cmd', warning: TICKET_WARNING });
    render(<ConnectHeadless client={f.client} pollMs={1000} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    await screen.findByText('cmd');
    expect(screen.getByText('Expires in 0:05')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.getByText(/This command expired/)).toBeTruthy();
    expect(screen.queryByText('cmd')).toBeNull();
    const calls = f.client.machines.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(f.client.machines.mock.calls.length).toBe(calls);
    fireEvent.click(screen.getByRole('button', { name: 'Create a new command' }));
    await waitFor(() => expect(f.client.issueTicket).toHaveBeenCalledTimes(2));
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
