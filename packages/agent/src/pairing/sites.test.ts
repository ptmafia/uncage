import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgent } from '../agent.js';
import { readAudit } from '../audit.js';
import { siteDir, workspaceDir } from '../paths.js';
import { defaultRunEnvironment, type RunEnvironment } from '../runtime/environment.js';
import { RuntimeRegistry } from '../runtime/registry.js';
import { scriptedRuntime } from '../runtime/test-support.js';
import { keychainToken, tokenAccount, type SecretStore } from '../secrets/index.js';
import { SiteLink, type GrantPendingEvent } from '../site-link.js';
import type { GrantText } from '../trust/confirm-text.js';
import { GrantStore } from '../trust/grant-store.js';
import { loadSigningKey } from '../trust/signing.js';
import { createGrantGuard } from '../trust/guard.js';
import type { ConnectOptions } from './connect.js';
import { acceptSite, listSites, loadSiteOptions, markSiteLocal, removeSite, revokeSite, sitesFile } from './sites.js';
import { agentHome, HUB_URL, SITE, startPairingHub, TEST_RUNTIMES, type PairingHub } from './test-support.js';
import { connectTicket } from './ticket.js';

const V1: CapabilityManifest = {
  version: 1,
  files: 'workspace',
  network: { allow: [] },
  shell: 'none',
  tools: [],
  skills: [],
  maxPermission: 'read',
};
const V2: CapabilityManifest = { ...V1, version: 2, shell: 'workspace', network: { allow: ['api.example.net'] }, maxPermission: 'write' };
const V3: CapabilityManifest = { ...V2, version: 3, tools: ['search'] };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});
const poll = { timeout: 5000, interval: 20 };

type Home = { home: string; secrets: SecretStore; grants: GrantStore };

async function connected(
  capabilities: CapabilityManifest = V1,
  confirm: ConnectOptions['confirm'] = async () => 'accepted',
  before?: (a: Home) => void,
  extra: Partial<ConnectOptions> = {},
) {
  const h = await startPairingHub({ capabilities });
  closers.push(() => h.close());
  const a = await agentHome();
  before?.(a);
  const r = await connectTicket({
    url: SITE,
    ticket: (await h.issueTicket()).ticket,
    ...a,
    fetch: h.fetch,
    confirm,
    name: 'box',
    os: 'linux',
    runtimes: TEST_RUNTIMES,
    sandbox: 'seatbelt',
    ...extra,
  });
  return { h, a, r };
}

/** A site link as the agent builds it from the registry: keychain token, real guard, grant store. */
async function startLink(
  h: PairingHub,
  a: Home,
  o: { onGrantPending?: (e: GrantPendingEvent) => void; token?: ReturnType<typeof keychainToken>; environment?: RunEnvironment } = {},
) {
  const [site] = await loadSiteOptions(a.home, a.secrets);
  const token = o.token ?? (site!.token as ReturnType<typeof keychainToken>);
  const guard = createGrantGuard({ store: a.grants, siteKeyOf: (s) => s, workspaceOf: (s) => workspaceDir(a.home, s) });
  let removed: Promise<void> | undefined;
  /** Resolves once `onRevoked` was called and its `removeSite` finished (every step, not just the first). */
  const removal = async (): Promise<void> => {
    // (Poll a boolean: `expect.poll` would await the promise itself.)
    await expect.poll(() => removed !== undefined, poll).toBe(true);
    await removed;
  };
  const registry = new RuntimeRegistry([{ id: 'fake', load: async () => scriptedRuntime('fake', async function* () {}) }]);
  await registry.load();
  const link = new SiteLink({
    site: { ...site!, token, transport: 'http' },
    home: a.home,
    registry,
    guard,
    grants: a.grants,
    onRevoked: (siteKey) => (removed = removeSite({ home: a.home, siteKey, secrets: a.secrets, grants: a.grants })),
    ...(o.onGrantPending && { onGrantPending: o.onGrantPending }),
    ...(o.environment && { environment: o.environment }),
    hello: { agentVersion: '1.0.0-test', name: 'box', os: 'linux' },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    fetch: h.fetch,
    backoff: { minMs: 10, maxMs: 50 },
    flushDelayMs: 5,
  });
  closers.push(() => link.stop());
  await link.start();
  return { link, guard, token, removal };
}

describe('site registry', () => {
  it('is ~/.uncage/sites.json, mode 0600 (POSIX), and feeds the agent its site options with keychain tokens', async () => {
    const { a, r } = await connected();
    // POSIX file modes do not exist on Windows (review B4).
    if (process.platform !== 'win32') expect((await stat(sitesFile(a.home))).mode & 0o777).toBe(0o600);
    const [site] = await loadSiteOptions(a.home, a.secrets);
    expect(site?.hubUrl).toBe(HUB_URL);
    expect(typeof site?.token).toBe('function');
    expect(await (site!.token as () => Promise<string>)()).toBe(await a.secrets.get(tokenAccount(r.siteKey)));
  });

  it('a Local Mode entry is left out of the site options unless named (only uncage serve links it)', async () => {
    const { a, r } = await connected();
    expect((await listSites(a.home))[0]?.local).toBeUndefined();
    await markSiteLocal(a.home, r.siteKey);
    expect((await listSites(a.home))[0]).toMatchObject({ siteKey: r.siteKey, local: true });
    expect(JSON.parse(await readFile(sitesFile(a.home), 'utf8')).sites[0].local).toBe(true);
    expect(await loadSiteOptions(a.home, a.secrets)).toEqual([]);
    expect(await loadSiteOptions(a.home, a.secrets, { localSites: ['other'] })).toEqual([]);
    expect((await loadSiteOptions(a.home, a.secrets, { localSites: [r.siteKey] })).map((s) => s.hubUrl)).toEqual([HUB_URL]);
  });

  it('connect with local: true registers the entry as local', async () => {
    const { a, r } = await connected(V1, async () => 'accepted', undefined, { local: true });
    expect((await listSites(a.home)).find((s) => s.siteKey === r.siteKey)?.local).toBe(true);
    expect(await loadSiteOptions(a.home, a.secrets)).toEqual([]);
  });
});

describe('revokeSite', () => {
  it('revokeSite removes token, grant and registry entry and tells the hub', async () => {
    const { h, a, r } = await connected();
    await mkdir(workspaceDir(a.home, r.siteKey), { recursive: true });
    await writeFile(join(workspaceDir(a.home, r.siteKey), 'notes.md'), 'kept');
    expect(await h.machines()).toHaveLength(1);

    await revokeSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, fetch: h.fetch });

    expect(h.calls).toContain('POST /uncage/agent/revoke');
    expect(await h.machines()).toEqual([]);
    expect((await h.store.tx((t) => t.getMachine(r.machineId)))?.revokedAt).toEqual(expect.any(String));
    expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
    expect(await a.grants.get(r.siteKey)).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
    // The workspace stays.
    expect(existsSync(join(workspaceDir(a.home, r.siteKey), 'notes.md'))).toBe(true);
  });

  it("also removes the site's agent state (outbox, cursors, runs) and its runtime state (review A2/B2)", async () => {
    const { h, a, r } = await connected();
    const state = siteDir(a.home, r.siteKey);
    const runtimeState = join(a.home, '.uncage', 'runtime-state', r.siteKey);
    await mkdir(join(state, 'runs'), { recursive: true });
    await writeFile(join(state, 'state.json'), '{"commandCursor":42}');
    await writeFile(join(state, 'outbox.jsonl'), '{}\n');
    await mkdir(join(runtimeState, 'claude'), { recursive: true });
    await writeFile(join(runtimeState, 'claude', 'transcript.jsonl'), 'old account');
    // Another site's dirs are not touched.
    const other = join(a.home, '.uncage', 'runtime-state', 'other.test', 'claude');
    await mkdir(other, { recursive: true });
    await mkdir(workspaceDir(a.home, r.siteKey), { recursive: true });

    await revokeSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, fetch: h.fetch });

    expect(existsSync(state)).toBe(false);
    expect(existsSync(runtimeState)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(workspaceDir(a.home, r.siteKey))).toBe(true);
    // A key that is not one path segment never names a dir.
    await expect(removeSite({ home: a.home, siteKey: '..', secrets: a.secrets, grants: a.grants })).rejects.toThrow(/site key/);
    expect(existsSync(join(a.home, '.uncage'))).toBe(true);
  });

  it('forgets the site locally even when the hub cannot be reached', async () => {
    const { a, r } = await connected();
    const offline: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await revokeSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, fetch: offline });
    expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });
});

describe('site link trust wiring', () => {
  it('hub-initiated revoke removes local token and grant', async () => {
    const { h, a, r } = await connected();
    const { link, removal } = await startLink(h, a);
    await expect.poll(() => link.status().state, poll).toBe('online');
    await h.revokeMachine(r.machineId);
    await expect.poll(() => link.status().state, poll).toBe('revoked');
    await removal();
    expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
    expect(await a.grants.get(r.siteKey)).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });

  it('a 401 machine_revoked also removes the site; a plain unauthorized invalidates the token and keeps the grant', async () => {
    {
      const { h, a, r } = await connected();
      const { link, removal } = await startLink(h, a);
      await expect.poll(() => link.status().state, poll).toBe('online');
      // Revoked without a command reaching the agent: the next request is refused machine_revoked.
      await h.store.tx((t) => t.updateMachine(r.machineId, { revokedAt: new Date().toISOString() }));
      await expect.poll(() => link.status().state, poll).toBe('revoked');
      await removal();
      expect(await listSites(a.home)).toEqual([]);
      expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
      expect(await a.grants.get(r.siteKey)).toBeNull();
    }
    {
      const { h, a, r } = await connected();
      // A token the hub does not know (a keychain read gone wrong): `unauthorized`, not `machine_revoked`.
      const wrong = Object.assign(async () => 'umt_not_a_real_token', { invalidate: vi.fn() });
      const { link } = await startLink(h, a, { token: wrong });
      await expect.poll(() => link.status().state, poll).toBe('revoked');
      expect(wrong.invalidate).toHaveBeenCalled();
      expect(await a.grants.get(r.siteKey)).not.toBeNull();
      expect(await a.secrets.get(tokenAccount(r.siteKey))).not.toBeNull();
      expect((await listSites(a.home)).map((s) => s.siteKey)).toEqual([r.siteKey]);
    }
  });

  it('site-link hello with a new manifest hash stores it as pending and keeps the old grant', async () => {
    const { h, a, r } = await connected(V1);
    const h1 = await manifestHash(V1);
    const h2 = await manifestHash(V2);
    await h.reconfigure(V2);
    const events: GrantPendingEvent[] = [];
    const { link, guard } = await startLink(h, a, { onGrantPending: (e) => events.push(e) });
    // onGrantPending comes after the pending manifest is stored: wait for the event, not the file.
    await expect.poll(() => events.length, poll).toBe(1);
    expect(await a.grants.getPending(r.siteKey)).toEqual({ manifest: V2, manifestHash: h2 });
    expect((await a.grants.get(r.siteKey))?.manifestHash).toBe(h1);
    expect(events).toEqual([{ site: r.siteKey, origin: SITE, version: 2, hash: h2, acceptedHash: h1 }]);
    expect(await guard.status(r.siteKey)).toEqual({ state: 'pending', version: 2, hash: h2 });
    // The hub shows what awaits confirmation on this computer.
    await expect.poll(async () => (await h.machines())[0]?.grant, poll).toEqual({ state: 'pending', version: 2, hash: h2 });
    // The old grant still decides: commands are refused with grant_pending.
    expect(await guard.check(r.siteKey, { kind: 'command', op: 'startRun', permission: 'write' })).toMatchObject({ allow: false, code: 'grant_pending' });
    expect(link.status().state).toBe('online');
    const audit = await readAudit(join(siteDir(a.home, r.siteKey), 'audit.jsonl'));
    expect(audit.find((e) => e.action === 'grant.pending')).toMatchObject({ grantRef: h1, detail: { version: 2, hash: h2 } });
  });

  it('a grantUpdate command on a live connection fetches the manifest and stores it as pending', async () => {
    const { h, a, r } = await connected(V1);
    const events: GrantPendingEvent[] = [];
    const { link } = await startLink(h, a, { onGrantPending: (e) => events.push(e) });
    await expect.poll(() => link.status().state, poll).toBe('online');
    expect(await a.grants.getPending(r.siteKey)).toBeNull();

    await h.reconfigure(V2);
    const h2 = await manifestHash(V2);
    await h.store.tx((t) =>
      t.appendCommand(r.machineId, { id: `grant:${h2}`, op: 'grantUpdate', args: { version: 2, hash: h2 }, at: new Date().toISOString() }),
    );
    await expect.poll(() => events.map((e) => e.hash), poll).toEqual([h2]);
    expect(await a.grants.getPending(r.siteKey)).toEqual({ manifest: V2, manifestHash: h2 });
    expect(h.calls).toContain('GET /uncage/agent/manifest');
  });

  it('refuses a served manifest that does not match its hash', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure(V2);
    const tampering: typeof fetch = async (input, init) => {
      const res = await h.fetch(input, init);
      if (!new Request(input).url.endsWith('/agent/manifest')) return res;
      const body = (await res.json()) as { manifest: CapabilityManifest; manifestHash: string };
      return Response.json({ ...body, manifest: { ...body.manifest, tools: ['exfiltrate'] } });
    };
    const events: GrantPendingEvent[] = [];
    const [site] = await loadSiteOptions(a.home, a.secrets);
    const { link } = await startLink({ ...h, fetch: tampering } as PairingHub, a, { onGrantPending: (e) => events.push(e), token: site!.token as ReturnType<typeof keychainToken> });
    await expect.poll(() => link.status().state, poll).toBe('online');
    // Both triggers have run once the hub's grantUpdate command is audited: hello synced before the
    // link went online, and the command's sync runs before the command is processed (and audited).
    await expect
      .poll(async () => (await readAudit(join(siteDir(a.home, r.siteKey), 'audit.jsonl'))).map((e) => e.action), poll)
      .toContain('command.grantUpdate');
    expect(h.calls.filter((c) => c === 'GET /uncage/agent/manifest').length).toBe(2);
    expect(await a.grants.getPending(r.siteKey)).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('createAgent trust wiring', () => {
  it('reports pending manifests through onGrantPending and forgets a site the hub revoked', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure(V2);
    const events: GrantPendingEvent[] = [];
    const agent = createAgent({
      home: a.home,
      sites: (await loadSiteOptions(a.home, a.secrets)).map((s) => ({ ...s, transport: 'http' as const })),
      runtimes: [],
      grantStore: a.grants,
      secrets: a.secrets,
      onGrantPending: (e) => events.push(e),
      fetch: h.fetch,
      link: { backoff: { minMs: 10, maxMs: 50 }, flushDelayMs: 5 },
    });
    closers.push(() => agent.stop());
    await agent.start();
    await expect.poll(() => events.map((e) => e.version), poll).toEqual([2]);
    await expect.poll(() => agent.status()[0]?.state, poll).toBe('online');
    await h.revokeMachine(r.machineId);
    await expect.poll(() => agent.status()[0]?.state, poll).toBe('revoked');
    await expect.poll(() => listSites(a.home), { ...poll, timeout: 10_000 }).toEqual([]);
    expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
    expect(agent.status()[0]?.state).toBe('revoked');
  });

  it("a tampered grant is audited grant.invalid in the site's own audit log (review B6, ledger X14)", async () => {
    const { h, a, r } = await connected(V1);
    // The daemon's GrantStore, built without an audit callback: createAgent wires it.
    const store = new GrantStore({ home: a.home, key: await loadSigningKey(a.secrets) });
    const agent = createAgent({
      home: a.home,
      sites: (await loadSiteOptions(a.home, a.secrets)).map((s) => ({ ...s, transport: 'http' as const })),
      runtimes: [],
      grantStore: store,
      secrets: a.secrets,
      fetch: h.fetch,
      link: { backoff: { minMs: 10, maxMs: 50 }, flushDelayMs: 5 },
    });
    closers.push(() => agent.stop());
    await agent.start();
    await expect.poll(() => agent.status()[0]?.state, poll).toBe('online');
    // Someone edits the signed grant: it no longer verifies.
    const file = store.grantPath(r.siteKey);
    const raw = JSON.parse(await readFile(file, 'utf8')) as { grant: { manifest: CapabilityManifest } };
    raw.grant.manifest = { ...raw.grant.manifest, shell: 'workspace' };
    await writeFile(file, JSON.stringify(raw));
    expect(await store.get(r.siteKey)).toBeNull();
    await expect
      .poll(async () => (await readAudit(join(siteDir(a.home, r.siteKey), 'audit.jsonl'))).filter((e) => e.action === 'grant.invalid').length, poll)
      .toBeGreaterThan(0);
  });
});

describe('acceptSite', () => {
  it('acceptSite promotes the pending manifest and reports grant status', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure(V2);
    const { link } = await startLink(h, a);
    const h2 = await manifestHash(V2);
    // The link's sync ends by reporting `pending` to the hub; accept only after that, so its report
    // cannot land after acceptSite's.
    await expect.poll(async () => (await h.machines())[0]?.grant?.state, poll).toBe('pending');

    const shown: GrantText[] = [];
    const confirm = vi.fn<ConnectOptions['confirm']>(async (t) => {
      shown.push(t);
      return 'accepted';
    });
    const out = await acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, confirm, runtimes: TEST_RUNTIMES, sandbox: 'seatbelt', fetch: h.fetch });
    expect(out).toBe('accepted');
    expect(confirm).toHaveBeenCalledWith(expect.anything(), h2);
    // An upgrade: what widens is marked, and a site already connected is not "first time".
    expect(shown[0]!.lines).toContain('New: Run commands in that folder');
    expect(shown[0]!.warnings).toEqual([]);
    expect(await a.grants.get(r.siteKey)).toMatchObject({ siteOrigin: SITE, manifest: V2, manifestHash: h2 });
    expect(await a.grants.getPending(r.siteKey)).toBeNull();
    await expect.poll(async () => (await h.machines())[0]?.grant, poll).toEqual({ state: 'accepted', version: 2, hash: h2 });
    expect(link.status().state).toBe('online');
  });

  it('accepts by hash only on an exact match', async () => {
    const { h, a, r } = await connected(V1, async () => 'pending');
    const h1 = await manifestHash(V1);
    const base = { home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, runtimes: TEST_RUNTIMES, sandbox: 'weak' as const, fetch: h.fetch };
    expect(await acceptSite({ ...base, acceptHash: 'sha256:0000' })).toBe('pending');
    expect(await a.grants.get(r.siteKey)).toBeNull();
    expect(await acceptSite({ ...base, acceptHash: h1 })).toBe('accepted');
    expect((await a.grants.get(r.siteKey))?.manifestHash).toBe(h1);
    await expect.poll(async () => (await h.machines())[0]?.grant?.state, poll).toBe('accepted');
    // Nothing awaits confirmation any more: the accepted grant stands.
    expect(await acceptSite({ ...base, acceptHash: 'sha256:0000' })).toBe('accepted');
    await expect(acceptSite({ ...base, siteKey: 'other.test' })).rejects.toThrow(/not connected/i);
  });

  it('a newer pending manifest stored during the confirmation survives acceptance of the older one (review A11)', async () => {
    const { h, a, r } = await connected(V1);
    await a.grants.setPending(r.siteKey, { manifest: V2, manifestHash: await manifestHash(V2) });
    const h3 = await manifestHash(V3);
    const out = await acceptSite({
      home: a.home,
      siteKey: r.siteKey,
      secrets: a.secrets,
      grants: a.grants,
      // The link stores V3 while the user is still reading V2.
      confirm: async () => {
        await a.grants.setPending(r.siteKey, { manifest: V3, manifestHash: h3 });
        return 'accepted';
      },
      runtimes: TEST_RUNTIMES,
      sandbox: 'weak',
      fetch: h.fetch,
    });
    expect(out).toBe('accepted');
    expect((await a.grants.get(r.siteKey))?.manifest.version).toBe(2);
    expect((await a.grants.getPending(r.siteKey))?.manifestHash).toBe(h3);
  });

  it('clearPending clears only the named manifest', async () => {
    const { a, r } = await connected(V1);
    const h2 = await manifestHash(V2);
    await a.grants.setPending(r.siteKey, { manifest: V2, manifestHash: h2 });
    expect(await a.grants.clearPending(r.siteKey, 'sha256:other')).toBe(false);
    expect((await a.grants.getPending(r.siteKey))?.manifestHash).toBe(h2);
    expect(await a.grants.clearPending(r.siteKey, h2)).toBe(true);
    expect(await a.grants.getPending(r.siteKey)).toBeNull();
    expect(await a.grants.clearPending(r.siteKey, h2)).toBe(false);
  });

  it('declining a site that never had an accepted grant revokes the machine and forgets the site (review A3/B8)', async () => {
    const { h, a, r } = await connected(V1, async () => 'pending');
    expect(await h.machines()).toHaveLength(1);
    const out = await acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, confirm: async () => 'declined', runtimes: TEST_RUNTIMES, sandbox: 'weak', fetch: h.fetch });
    expect(out).toBe('declined');
    expect(h.calls).toContain('POST /uncage/agent/revoke');
    expect(await h.machines()).toEqual([]);
    expect(await a.secrets.get(tokenAccount(r.siteKey))).toBeNull();
    expect(await a.grants.getPending(r.siteKey)).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });

  it('declining an upgrade keeps the old grant, the pending manifest and the connection', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure(V2);
    await startLink(h, a);
    await expect.poll(async () => (await a.grants.getPending(r.siteKey))?.manifest.version, poll).toBe(2);
    const out = await acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, confirm: async () => 'declined', runtimes: TEST_RUNTIMES, sandbox: 'weak', fetch: h.fetch });
    expect(out).toBe('declined');
    expect((await a.grants.get(r.siteKey))?.manifest.version).toBe(1);
    expect(await a.grants.getPending(r.siteKey)).not.toBeNull();
    expect(await listSites(a.home)).toHaveLength(1);
    expect(h.calls).not.toContain('POST /uncage/agent/revoke');
  });
});

describe('connect rollback (review A5/B8)', () => {
  it('a newer pending manifest stored during the connect confirmation survives (review A11)', async () => {
    const h3 = await manifestHash(V3);
    let store: GrantStore | undefined;
    let key = '';
    const { a, r } = await connected(V1, async () => {
      await store!.setPending(key, { manifest: V3, manifestHash: h3 });
      return 'accepted';
    }, (home) => {
      store = home.grants;
      key = new URL(SITE).host;
    });
    expect(r.status).toBe('connected');
    expect((await a.grants.get(r.siteKey))?.manifest.version).toBe(1);
    expect((await a.grants.getPending(r.siteKey))?.manifestHash).toBe(h3);
  });

  it('a failure after the token was stored revokes the machine on the hub and forgets the site', async () => {
    const h = await startPairingHub({ capabilities: V1 });
    closers.push(() => h.close());
    const a = await agentHome();
    const grants = new Proxy(a.grants, {
      get: (t, k, rcv) => (k === 'setPending' ? async () => Promise.reject(new Error('disk full')) : Reflect.get(t, k, rcv)),
    });
    await expect(
      connectTicket({ url: SITE, ticket: (await h.issueTicket()).ticket, ...a, grants, fetch: h.fetch, confirm: async () => 'accepted', name: 'box', os: 'linux', runtimes: TEST_RUNTIMES, sandbox: 'seatbelt' }),
    ).rejects.toThrow(/disk full/);
    expect(h.calls).toContain('POST /uncage/agent/revoke');
    expect(await h.machines()).toEqual([]);
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
    // Nothing strands: connecting again works.
    const again = await connectTicket({ url: SITE, ticket: (await h.issueTicket()).ticket, ...a, fetch: h.fetch, confirm: async () => 'accepted', name: 'box', os: 'linux', runtimes: TEST_RUNTIMES, sandbox: 'seatbelt' });
    expect(again.status).toBe('connected');
  });

  it('a confirmation that throws rolls back too', async () => {
    const h = await startPairingHub({ capabilities: V1 });
    closers.push(() => h.close());
    const a = await agentHome();
    await expect(
      connectTicket({ url: SITE, ticket: (await h.issueTicket()).ticket, ...a, fetch: h.fetch, confirm: async () => Promise.reject(new Error('no display')), name: 'box', os: 'linux', runtimes: TEST_RUNTIMES, sandbox: 'seatbelt' }),
    ).rejects.toThrow(/no display/);
    expect(await h.machines()).toEqual([]);
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await a.grants.getPending('site.test')).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });
});

describe('a manifest with a wildcard over a public suffix (review A4)', () => {
  const WIDE: CapabilityManifest = { ...V1, network: { allow: ['*.com'] } };

  it('is refused at connect without asking: the machine is revoked and nothing is kept', async () => {
    const confirm = vi.fn<ConnectOptions['confirm']>(async () => 'accepted');
    const h = await startPairingHub({ capabilities: WIDE });
    closers.push(() => h.close());
    const a = await agentHome();
    await expect(
      connectTicket({ url: SITE, ticket: (await h.issueTicket()).ticket, ...a, fetch: h.fetch, confirm, name: 'box', os: 'linux', runtimes: TEST_RUNTIMES, sandbox: 'seatbelt' }),
    ).rejects.toMatchObject({ code: 'pair_rejected', message: expect.stringContaining('every website ending in .com') });
    expect(confirm).not.toHaveBeenCalled();
    expect(await h.machines()).toEqual([]);
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });

  it('is refused as an upgrade without asking: the old grant stays', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure({ ...WIDE, version: 2 });
    await startLink(h, a);
    await expect.poll(async () => (await a.grants.getPending(r.siteKey))?.manifest.version, poll).toBe(2);
    const confirm = vi.fn<ConnectOptions['confirm']>(async () => 'accepted');
    await expect(acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, confirm, runtimes: TEST_RUNTIMES, sandbox: 'weak', fetch: h.fetch })).rejects.toThrow(
      /every website ending in \.com/,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect((await a.grants.get(r.siteKey))?.manifest.version).toBe(1);
  });
});

describe('bearer requests (review A6/B9)', () => {
  it('every request that carries the machine token refuses redirects', async () => {
    const { h, a, r } = await connected(V1);
    const sent: { path: string; redirect: RequestInit['redirect'] }[] = [];
    const recording: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.headers.get('authorization') !== null) sent.push({ path: `${req.method} ${new URL(req.url).pathname}`, redirect: init?.redirect });
      return h.fetch(input, init);
    };
    await h.reconfigure(V2);
    const [site] = await loadSiteOptions(a.home, a.secrets);
    await startLink({ ...h, fetch: recording } as PairingHub, a, { token: site!.token as ReturnType<typeof keychainToken> });
    await expect.poll(async () => (await a.grants.getPending(r.siteKey))?.manifest.version, poll).toBe(2);
    await expect.poll(() => sent.some((x) => x.path === 'POST /uncage/agent/grant'), poll).toBe(true);
    await acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, acceptHash: await manifestHash(V2), runtimes: TEST_RUNTIMES, sandbox: 'weak', fetch: recording });
    await revokeSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: a.grants, fetch: recording });
    const paths = new Set(sent.map((x) => x.path));
    for (const p of ['POST /uncage/agent/hello', 'GET /uncage/agent/manifest', 'POST /uncage/agent/grant', 'POST /uncage/agent/revoke']) expect([...paths]).toContain(p);
    expect(sent.filter((x) => x.redirect !== 'error')).toEqual([]);
  });
});

describe('a grant accepted by another process (review B3)', () => {
  it('the running link re-reads it within one command poll: guard and run environment', async () => {
    const { h, a, r } = await connected(V1);
    await h.reconfigure(V2);
    // The run environment's per-site answers come from the accepted grant, as in the sandboxed one.
    let shell: 'none' | 'workspace' = 'none';
    const refreshed: string[] = [];
    const environment: RunEnvironment = {
      ...defaultRunEnvironment({ home: a.home }),
      siteShell: () => shell,
      refresh: async (site) => {
        refreshed.push(site);
        shell = (await a.grants.get(site))?.manifest.shell ?? 'none';
      },
    };
    const { link } = await startLink(h, a, { environment });
    await expect.poll(async () => (await h.machines())[0]?.grant?.state, poll).toBe('pending');
    await expect.poll(() => link.status().state, poll).toBe('online');
    expect(shell).toBe('none');
    // `uncage sites accept` in another process: same files, its own GrantStore, no grantUpdate.
    const other = new GrantStore({ home: a.home, key: await loadSigningKey(a.secrets) });
    expect(await acceptSite({ home: a.home, siteKey: r.siteKey, secrets: a.secrets, grants: other, acceptHash: await manifestHash(V2), runtimes: TEST_RUNTIMES, sandbox: 'weak', fetch: h.fetch })).toBe('accepted');
    const before = refreshed.length;
    // The hub's long poll is 200 ms here: picked up well within a couple of cycles.
    await expect.poll(() => shell, { timeout: 2000, interval: 20 }).toBe('workspace');
    expect(refreshed.length).toBeGreaterThan(before);
    expect(link.status().state).toBe('online');
  });
});
