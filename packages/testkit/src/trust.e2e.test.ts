import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PairError, acceptSite, grantFile, listSites, tokenAccount, workspaceDir } from '@uncage/agent';
import { TICKET_TTL_MS, manifestHash, type CapabilityManifest, type HubEvent } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeRuntime, fakeRuntimeSource, type FakeRuntime } from './fake-runtime.js';
import { TRUST_HUB_URL, TRUST_SITE, openAgentHome, pairAgent, startTrustHub, trustHarness, type TrustHarness } from './trust-harness.js';

// Spec §6 end to end with a fake runtime (default run, no OS dependence): pairing (loopback PKCE
// with a fake browser, ticket), the locally signed grant, the real `createGrantGuard` on every
// command and approval, and `sandboxedRunEnvironment` (kind `weak`: the egress proxy without an OS
// sandbox; the real sandboxes are the gated suites). Plan threat table T7, T9, T10, T11 (+ I4, §7.4).

const BASE: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'workspace', tools: [], skills: [], maxPermission: 'write' };
const WAIT = { timeout: 10_000, interval: 25 };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
});

const done = (text = 'done') => [
  { emit: { type: 'message.started' as const, messageId: 'm1' } },
  { emit: { type: 'message.completed' as const, messageId: 'm1', text } },
  { end: 'completed' as const },
];

async function harness(manifest: CapabilityManifest = BASE, o: { rt?: FakeRuntime; pair?: 'loopback' | 'ticket' } = {}): Promise<{ h: TrustHarness; rt: FakeRuntime }> {
  const rt = o.rt ?? fakeRuntime({ script: () => done() });
  const h = await trustHarness({ manifest, runtimes: [fakeRuntimeSource(rt)], ...(o.pair && { pair: o.pair }) });
  closers.push(() => h.close());
  return { h, rt };
}

const failure = (events: HubEvent[], runId: string) =>
  (events.find((e) => e.type === 'run.failed' && e.runId === runId)?.payload as { error?: { code: string; message: string } } | undefined)?.error;

describe('trust end to end', () => {
  it('pairing then a granted run completes', async () => {
    const { h, rt } = await harness();
    // Paired over loopback: token in the secret store, the grant signed on disk, the hub told.
    expect(h.siteKey).toBe('site.test');
    expect(await h.stores.secrets.get(tokenAccount(h.siteKey))).toMatch(/^umt_/);
    expect(JSON.parse(await readFile(grantFile(h.home, h.siteKey), 'utf8'))).toHaveProperty('signature');
    const [machine] = await h.hub.machines();
    expect(machine).toMatchObject({ id: h.machineId, connectedVia: 'loopback', grant: { state: 'accepted', version: 1, hash: h.manifestHash } });
    expect(await listSites(h.home)).toEqual([expect.objectContaining({ siteKey: 'site.test', origin: TRUST_SITE, hubUrl: TRUST_HUB_URL })]);

    const { sessionId, runId } = await h.browser.startRun({ prompt: 'hello' });
    expect(await h.browser.waitRun(runId)).toBe('completed');
    const texts = (await h.browser.events(sessionId)).flatMap((e) => (e.type === 'message.completed' ? [(e.payload as { text: string }).text] : []));
    expect(texts).toEqual(['done']);

    // The run got the sandboxed environment: the site workspace, the per-run egress proxy, no OS sandbox under `weak`.
    const exec = rt.runs[0]!.exec;
    expect(exec.workspace).toBe(workspaceDir(h.home, h.siteKey));
    expect(exec.proxy?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(exec.env.HTTPS_PROXY).toBe(exec.proxy!.url);
    expect(exec.network?.allow).toEqual(['site.test:443']);
    expect(exec.shell).toBe('workspace');
    expect(exec.wrap).toBeNull();
    // Every command was checked against the signed grant.
    const audit = await h.audit();
    expect(audit.find((e) => e.action === 'command.startRun')).toMatchObject({ runId, decision: 'allow', grantRef: h.manifestHash, detail: { permission: 'write' } });
    expect(audit.find((e) => e.action === 'command.createSession')).toMatchObject({ decision: 'allow', grantRef: h.manifestHash });
  });

  it('browser approval of a shell command under shell:none is refused', async () => {
    const rt = fakeRuntime({
      script: () => [{ approval: { kind: 'shell', title: 'Run ls?', command: 'ls' } }, ...done()],
    });
    const { h } = await harness({ ...BASE, shell: 'none' }, { rt });
    const { sessionId, runId } = await h.browser.startRun({ prompt: 'list files' });
    // A browser that allows whatever it is asked.
    const approver = h.browser.autoApprove(sessionId, 'allow');
    try {
      expect(await h.browser.waitRun(runId)).toBe('completed');
    } finally {
      await approver.stop();
    }
    // The guard refuses the request itself (runtime.shell): no browser is ever asked, the run sees deny.
    expect(rt.approvals).toEqual(['deny']);
    expect(approver.seen).toEqual([]);
    expect((await h.browser.events(sessionId)).map((e) => e.type)).not.toContain('approval.requested');
    expect((await h.audit()).filter((e) => e.action === 'runtime.shell')).toEqual([
      expect.objectContaining({ runId, decision: 'deny', grantRef: h.manifestHash, detail: { runtime: 'fake', code: 'grant_denied' } }),
    ]);
  });

  it('a browser allow decided after the grant narrowed to shell:none is refused', async () => {
    const rt = fakeRuntime({
      script: () => [{ approval: { kind: 'shell', title: 'Run ls?', command: 'ls' } }, ...done()],
    });
    const { h } = await harness(BASE, { rt });
    const { sessionId, runId } = await h.browser.startRun({ prompt: 'list files' });
    // Asked under shell: workspace, the approval waits in the browser.
    let approvalId = '';
    await vi.waitFor(async () => {
      const ev = (await h.browser.events(sessionId)).find((e) => e.type === 'approval.requested');
      approvalId = (ev?.payload as { approval?: { id?: string } } | undefined)?.approval?.id ?? '';
      expect(approvalId).not.toBe('');
    }, WAIT);
    // Meanwhile the site narrows its manifest to shell: none and the user accepts it on this computer.
    const narrow: CapabilityManifest = { ...BASE, version: 2, shell: 'none' };
    const narrowHash = await manifestHash(narrow);
    await h.hub.reconfigure(narrow);
    await vi.waitFor(async () => expect((await h.stores.grants.getPending(h.siteKey))?.manifestHash).toBe(narrowHash), WAIT);
    const accept = { home: h.home, siteKey: h.siteKey, secrets: h.stores.secrets, grants: h.stores.grants, runtimes: [], sandbox: 'weak' as const, fetch: h.hub.fetch };
    expect(await acceptSite({ ...accept, acceptHash: narrowHash })).toBe('accepted');

    // The browser allows (the hub accepts the decision); the agent re-checks it against the grant now in force.
    expect(await h.browser.approve(approvalId, 'allow')).toBe(200);
    expect(await h.browser.waitRun(runId)).toBe('completed');
    expect(rt.approvals).toEqual(['deny']);
    expect((await h.audit()).filter((e) => e.action === 'approval.decide')).toEqual([
      expect.objectContaining({ runId, decision: 'deny', grantRef: narrowHash, detail: { requested: 'allow', code: 'grant_denied' } }),
    ]);
  });

  it('startRun above maxPermission is refused: policy_denied by the hub, grant_denied by the agent', async () => {
    const { h, rt } = await harness({ ...BASE, maxPermission: 'write' });
    const sessionId = await h.browser.createSession('fake');
    // The hub's precheck (display only) refuses it first.
    const refused = await h.browser.startRun({ sessionId, prompt: 'go', permission: 'grant' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 403, body: { code: 'policy_denied' } });
    // A hub that skips the precheck (compromised or buggy) still cannot widen the run: the agent decides (I4).
    await h.hub.store.tx((t) =>
      t.appendCommand(h.machineId, {
        id: 'forged-start',
        op: 'startRun',
        args: { sessionId, runId: 'run_forged', prompt: 'go', permission: 'grant', tools: [], runtime: 'fake', settings: {} },
        at: new Date().toISOString(),
      }),
    );
    await vi.waitFor(async () => {
      expect((await h.audit()).find((e) => e.action === 'command.startRun')).toMatchObject({
        runId: 'run_forged',
        decision: 'deny',
        grantRef: h.manifestHash,
        detail: { permission: 'grant', code: 'grant_denied' },
      });
    }, WAIT);
    expect(rt.runs).toEqual([]);
  });

  it('manifest upgrade on the hub leaves the agent pending until acceptSite', async () => {
    const v1: CapabilityManifest = { ...BASE, shell: 'none', maxPermission: 'read' };
    const v2: CapabilityManifest = { ...BASE, version: 2, shell: 'workspace', maxPermission: 'write' };
    const v2Hash = await manifestHash(v2);
    const { h, rt } = await harness(v1);
    await h.hub.reconfigure(v2);
    // The agent fetched the new manifest, keeps it pending and tells the hub.
    await vi.waitFor(async () => expect((await h.hub.machines())[0]?.grant).toEqual({ state: 'pending', version: 2, hash: v2Hash }), WAIT);
    expect(await h.stores.grants.getPending(h.siteKey)).toEqual({ manifest: v2, manifestHash: v2Hash });

    // The hub now lets a write run through; the agent's old grant refuses it, naming the pending upgrade.
    const first = await h.browser.startRun({ runtime: 'fake', prompt: 'write something', permission: 'write' });
    expect(await h.browser.waitRun(first.runId)).toBe('failed');
    expect(failure(await h.browser.events(first.sessionId), first.runId)).toMatchObject({ code: 'grant_pending', message: expect.stringContaining('uncage sites accept') });
    expect(rt.runs).toEqual([]);

    // A hash that is not the pending manifest's accepts nothing.
    const accept = { home: h.home, siteKey: h.siteKey, secrets: h.stores.secrets, grants: h.stores.grants, runtimes: [], sandbox: 'weak' as const, fetch: h.hub.fetch };
    expect(await acceptSite({ ...accept, acceptHash: h.manifestHash })).toBe('pending');
    expect((await h.stores.grants.get(h.siteKey))?.manifestHash).toBe(h.manifestHash);

    expect(await acceptSite({ ...accept, acceptHash: v2Hash })).toBe('accepted');
    expect((await h.stores.grants.get(h.siteKey))?.manifestHash).toBe(v2Hash);
    expect((await h.hub.machines())[0]?.grant).toEqual({ state: 'accepted', version: 2, hash: v2Hash });
    const second = await h.browser.startRun({ sessionId: first.sessionId, prompt: 'write it now', permission: 'write' });
    expect(await h.browser.waitRun(second.runId)).toBe('completed');
    expect(rt.runs.map((r) => r.permission)).toEqual(['write']);
    expect((await h.audit()).filter((e) => e.action === 'command.startRun').map((e) => [e.decision, e.grantRef, e.detail?.code])).toEqual([
      ['deny', h.manifestHash, 'grant_pending'],
      ['allow', v2Hash, undefined],
    ]);
  });

  it('hub revoke ends the link and removes the local token', async () => {
    const { h } = await harness();
    expect(await h.stores.secrets.get(tokenAccount(h.siteKey))).not.toBeNull();
    await h.hub.revokeMachine(h.machineId);
    await vi.waitFor(() => expect(h.agent.status()[0]?.state).toBe('revoked'), WAIT);
    await vi.waitFor(async () => expect(await h.stores.secrets.get(tokenAccount(h.siteKey))).toBeNull(), WAIT);
    await vi.waitFor(async () => expect(await listSites(h.home)).toEqual([]), WAIT);
    expect(await h.stores.grants.get(h.siteKey)).toBeNull();
    expect(await h.hub.machines()).toEqual([]);
  });

  it('ticket pairing end to end with notification', async () => {
    const { h } = await harness(BASE, { pair: 'ticket' });
    const [machine] = await h.hub.machines();
    expect(machine).toMatchObject({ id: h.machineId, connectedVia: 'ticket', name: 'trust-box', grant: { state: 'accepted', hash: h.manifestHash } });
    // The account owner is told a computer connected: name, OS, source IP and a disconnect link.
    expect(h.hub.notices).toEqual([
      {
        userId: 'u1',
        via: 'ticket',
        machine: { id: h.machineId, name: 'trust-box', os: `${process.platform} test`, ip: '203.0.113.7' },
        at: expect.any(String),
        disconnectUrl: expect.stringContaining(h.machineId),
      },
    ]);
    const { runId } = await h.browser.startRun({ prompt: 'hello' });
    expect(await h.browser.waitRun(runId)).toBe('completed');
  });

  it('expired and replayed tickets fail', async () => {
    const hub = await startTrustHub(BASE);
    closers.push(() => hub.close());
    const acceptHash = await manifestHash(BASE);
    const home = async () => {
      const dir = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-trust-')));
      closers.push(() => rm(dir, { recursive: true, force: true }));
      return openAgentHome(dir);
    };

    // Expired (10 min): refused, nothing kept on either side.
    const expired = await hub.issueTicket();
    hub.advance(TICKET_TTL_MS + 1);
    const a = await home();
    await expect(pairAgent(hub, a, { via: 'ticket', ticket: expired.ticket, acceptHash })).rejects.toMatchObject({ code: 'ticket_expired' });
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
    expect(await hub.machines()).toEqual([]);

    // Single use: the first redemption connects, a replay from another computer is refused.
    const { ticket } = await hub.issueTicket();
    expect(await pairAgent(hub, await home(), { via: 'ticket', ticket, acceptHash })).toMatchObject({ status: 'connected' });
    const b = await home();
    const replay = await pairAgent(hub, b, { via: 'ticket', ticket, acceptHash }).catch((e: unknown) => e);
    expect(replay).toBeInstanceOf(PairError);
    expect(replay).toMatchObject({ code: 'ticket_used' });
    expect(await b.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await hub.machines()).toHaveLength(1);
    expect(hub.notices).toHaveLength(1);
  });

  it('second account cannot bind the same site', async () => {
    const { h } = await harness();
    const token = await h.stores.secrets.get(tokenAccount(h.siteKey));
    // Another account (u2) tries both ways on the same computer: refused before any pairing request reaches the hub.
    for (const via of ['loopback', 'ticket'] as const) {
      const e = await pairAgent(h.hub, h.stores, { via, user: 'u2', acceptHash: h.manifestHash }).catch((x: unknown) => x);
      expect(e, via).toBeInstanceOf(PairError);
      expect(e, via).toMatchObject({ code: 'already_bound' });
    }
    expect(await h.hub.machines('u2')).toEqual([]);
    expect(await h.stores.secrets.get(tokenAccount(h.siteKey))).toBe(token);
    expect(h.agent.status()[0]?.state).toBe('online');
    expect(existsSync(grantFile(h.home, h.siteKey))).toBe(true);
    const { runId } = await h.browser.startRun({ prompt: 'still mine' });
    expect(await h.browser.waitRun(runId)).toBe('completed');
  });
});
