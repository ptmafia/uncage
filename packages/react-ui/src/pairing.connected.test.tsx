import { createHash } from 'node:crypto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createUncageClient, type UncageClient } from '@uncage/client';
import { DEFAULT_MANIFEST, TICKET_WARNING } from '@uncage/protocol';
import { FakeAgent, startHubHarness, type HubHarness } from '@uncage/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectHeadless, MachineList, PairPage } from './index.js';

/**
 * The pairing and machines UI against a real in-process `@uncage/hub` (PGlite): the pair page's
 * approval comes back as the hub's loopback redirect, a ticket is exchanged on the agent route the
 * CLI uses, and Disconnect revokes the machine in the hub.
 */

const USER = 'u1';
const TIMEOUT = { timeout: 8_000 };
const IP = '203.0.113.7';

let harness: HubHarness | undefined;
let agent: FakeAgent | undefined;

afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  await agent?.stop();
  await harness?.close();
  agent = harness = undefined;
});

async function setup(): Promise<{ h: HubHarness; client: UncageClient }> {
  const h = (harness = await startHubHarness({
    user: USER,
    pollIntervalMs: 20,
    longPollMs: 2_000,
    userLabels: { [USER]: 'ada@site.test' },
    clientIp: () => IP,
    capabilities: { ...DEFAULT_MANIFEST, tools: ['search_orders'], maxPermission: 'write' },
  }));
  return { h, client: createUncageClient({ baseUrl: h.baseUrl, fetch: h.fetchAs(USER) }) };
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** An agent-side call (no browser session). */
const agentPost = (h: HubHarness, path: string, body: unknown) =>
  h.hubs[0]!.handle(new Request(`${h.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

describe('pairing UI against a real hub', () => {
  it('pair page approve: the hub returns the loopback redirect and its code pairs the computer', { timeout: 20_000 }, async () => {
    const { h, client } = await setup();
    const verifier = b64url(Buffer.from('v'.repeat(48)));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const params = { challenge, callback: 'http://127.0.0.1:45678/cb', state: 'st_1' };
    const onRedirect = vi.fn();
    render(<PairPage client={client} params={params} onRedirect={onRedirect} />);
    expect(await screen.findByText('Signed in as ada@site.test', undefined, TIMEOUT)).toBeTruthy();
    expect(screen.getByText('search_orders')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Connect this computer' }));
    await waitFor(() => expect(onRedirect).toHaveBeenCalled(), TIMEOUT);
    const redirect = new URL(onRedirect.mock.calls[0]![0] as string);
    expect(`${redirect.origin}${redirect.pathname}`).toBe('http://127.0.0.1:45678/cb');
    expect(redirect.searchParams.get('state')).toBe('st_1');

    // What the agent does with it: exchange code + verifier for a machine token.
    const res = await agentPost(h, '/agent/pair/exchange', { code: redirect.searchParams.get('code'), verifier, name: 'Ada MacBook', os: 'darwin' });
    expect(res!.status).toBe(200);
    const paired = (await client.machines()).find((m) => m.name === 'Ada MacBook');
    expect(paired).toMatchObject({ connectedVia: 'loopback', ip: IP });
  });

  it('pair page shows the hub error for a non-loopback callback', { timeout: 20_000 }, async () => {
    const { client } = await setup();
    const onRedirect = vi.fn();
    render(<PairPage client={client} params={{ challenge: 'A'.repeat(43), callback: 'http://localhost:45678/cb', state: 'st_1' }} onRedirect={onRedirect} />);
    expect((await screen.findByRole('alert', undefined, TIMEOUT)).textContent).toContain('The callback must be http://127.0.0.1:<port>/cb');
    expect(screen.queryByRole('button', { name: 'Connect this computer' })).toBeNull();
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('ticket: a real exchange creates the machine, the notice appears and Disconnect revokes it in the hub', { timeout: 30_000 }, async () => {
    const { h, client } = await setup();
    render(<ConnectHeadless client={client} pollMs={100} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a headless computer' }));
    const command = (await screen.findByText(/^uncage connect https:\/\/site\.test --ticket /, undefined, TIMEOUT)).textContent!;
    expect(screen.getByText(TICKET_WARNING)).toBeTruthy();
    const ticket = command.split('--ticket ')[1]!;

    const res = await agentPost(h, '/agent/pair/ticket', { ticket, name: 'ci-runner', os: 'linux' });
    expect(res!.status).toBe(200);
    const { machineId } = (await res!.json()) as { machineId: string };

    const notice = await screen.findByRole('status', { name: 'New computer connected' }, TIMEOUT);
    expect(notice.textContent).toContain(`ci-runner (Linux · ${IP}) connected just now.`);
    // Paired, but its agent has not called the hub yet: not online (hub fix, round 1).
    expect((await client.machines()).find((m) => m.id === machineId)).toMatchObject({ online: false, awaitingAgent: true });
    fireEvent.click(within(notice).getByRole('button', { name: 'Disconnect' }));
    await screen.findByText(/ci-runner was disconnected/, undefined, TIMEOUT);
    expect((await client.machines()).map((m) => m.id)).not.toContain(machineId);
    // The ticket was single use.
    expect((await agentPost(h, '/agent/pair/ticket', { ticket, name: 'again', os: 'linux' }))!.status).toBe(400);
  });

  it('machine list: runtimes the agent reports, and Disconnect with confirm revokes in the hub', { timeout: 30_000 }, async () => {
    const { h, client } = await setup();
    agent = new FakeAgent({
      baseUrl: h.baseUrl,
      token: h.machineToken,
      fetch: h.fetchAs(USER),
      script: { onStartRun: () => [] },
      retryMs: 20,
      runtimes: [
        { id: 'claude', displayName: 'Claude Code', available: true, login: 'ok', outerSandbox: 'weak' },
        { id: 'codex', displayName: 'Codex', available: false, login: 'missing', reason: 'Codex is not signed in on this computer.', hint: 'Run `codex login`, then reload.' },
      ],
    });
    await agent.start();
    render(<MachineList client={client} highlight={h.machineId} pollMs={200} />);
    const item = await screen.findByRole('listitem', { name: 'fake-agent' }, TIMEOUT);
    await within(item).findByText('Weaker isolation on this computer', undefined, TIMEOUT);
    expect(item.getAttribute('data-highlight')).toBe('true');
    expect(within(item).getByText('Codex is not signed in on this computer.')).toBeTruthy();
    expect(within(item).getByText('Run `codex login`, then reload.')).toBeTruthy();
    expect(within(item).getByText('Online')).toBeTruthy();

    fireEvent.click(within(item).getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(within(within(item).getByRole('group', { name: 'Disconnect fake-agent?' })).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'fake-agent' })).toBeNull(), TIMEOUT);
    expect(await client.machines()).toEqual([]);
  });
});
