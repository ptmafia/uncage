import { manifestHash, TICKET_TTL_MS, type CapabilityManifest } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokenAccount } from '../secrets/index.js';
import { confirmGrant } from '../trust/confirm.js';
import type { ExecFn } from '../trust/confirm-dialog.js';
import { PairError, type ConnectOptions } from './connect.js';
import { listSites } from './sites.js';
import { agentHome, SITE, startPairingHub, TEST_RUNTIMES, type PairingHub } from './test-support.js';
import { connectTicket } from './ticket.js';

const MANIFEST: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: [] },
  shell: 'none',
  tools: [],
  skills: [],
  maxPermission: 'read',
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

async function hub(): Promise<PairingHub> {
  const h = await startPairingHub({ capabilities: MANIFEST });
  closers.push(() => h.close());
  return h;
}

const base = (over: Partial<ConnectOptions> = {}): Omit<ConnectOptions, 'url' | 'home' | 'secrets' | 'grants' | 'fetch'> => ({
  confirm: async () => 'accepted',
  name: 'ci-box',
  os: 'linux 6.8',
  runtimes: TEST_RUNTIMES,
  sandbox: 'bwrap',
  ...over,
});

describe('connectTicket', () => {
  it('connects with a ticket the signed-in user issued', async () => {
    const h = await hub();
    const a = await agentHome();
    const { ticket } = await h.issueTicket();
    const r = await connectTicket({ url: SITE, ticket, ...a, fetch: h.fetch, ...base() });
    expect(r).toMatchObject({ status: 'connected', siteKey: 'site.test', origin: SITE });
    const [machine] = await h.machines();
    expect(machine).toMatchObject({ id: r.machineId, connectedVia: 'ticket', name: 'ci-box', grant: { state: 'accepted' } });
    expect(h.notices.map((n) => n.via)).toEqual(['ticket']);
    expect(await a.secrets.get(tokenAccount('site.test'))).toMatch(/^umt_/);
  });

  it('connectTicket surfaces ticket_expired', async () => {
    const h = await hub();
    const a = await agentHome();
    const { ticket } = await h.issueTicket();
    h.advance(TICKET_TTL_MS + 1);
    const e = await connectTicket({ url: SITE, ticket, ...a, fetch: h.fetch, ...base() }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PairError);
    expect((e as PairError).code).toBe('ticket_expired');
    expect(await listSites(a.home)).toEqual([]);
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
  });

  it('ticket_used on replay', async () => {
    const h = await hub();
    const { ticket } = await h.issueTicket();
    await connectTicket({ url: SITE, ticket, ...(await agentHome()), fetch: h.fetch, ...base() });
    const other = await agentHome();
    await expect(connectTicket({ url: SITE, ticket, ...other, fetch: h.fetch, ...base() })).rejects.toMatchObject({ code: 'ticket_used' });
    expect(await h.machines()).toHaveLength(1);
    // An unknown ticket.
    await expect(connectTicket({ url: SITE, ticket: 'uct_nope', ...other, fetch: h.fetch, ...base() })).rejects.toMatchObject({
      code: 'pair_code_invalid',
    });
  });

  it('connectTicket with acceptHash connects without prompting', async () => {
    const h = await hub();
    const hash = await manifestHash(MANIFEST);
    const exec = vi.fn<ExecFn>(async () => ({ stdout: '', stderr: '' }));
    const prompt = vi.fn(async () => 'site.test');
    const deps = { platform: 'linux' as const, exec, env: {}, isTTY: false, prompt };
    const confirmWith = (acceptHash: string): ConnectOptions['confirm'] => (text, manifestHash) =>
      confirmGrant({ text, manifestHash, mode: 'none', acceptHash, deps });

    const a = await agentHome();
    const ok = await connectTicket({ url: SITE, ticket: (await h.issueTicket()).ticket, ...a, fetch: h.fetch, ...base({ confirm: confirmWith(hash) }) });
    expect(ok.status).toBe('connected');
    expect((await a.grants.get('site.test'))?.manifestHash).toBe(hash);

    // A hash for another manifest (the site widened it since) leaves the grant pending.
    const b = await agentHome();
    const pending = await connectTicket({
      url: SITE,
      ticket: (await h.issueTicket()).ticket,
      ...b,
      fetch: h.fetch,
      ...base({ confirm: confirmWith('sha256:0000') }),
    });
    expect(pending.status).toBe('pending');
    expect(await b.grants.get('site.test')).toBeNull();
    expect((await b.grants.getPending('site.test'))?.manifestHash).toBe(hash);

    expect(exec).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });
});
