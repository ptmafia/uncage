import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantFile, listSites, siteDir, siteKey, sitesFile, tokenAccount, type AgentLogger } from '@uncage/agent';
import { manifestHash, type CapabilityManifest, type HubEvent } from '@uncage/protocol';
import { systemTool } from '@uncage/protocol/node';
import { startNodeHub, type NodeHub } from '@uncage/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configFile } from '../config.js';
import { openContext, type CliContext } from '../context.js';
import { reexecDaemon, runDaemon, startDaemon, type Daemon, type DaemonStatus } from './agent-daemon.js';
import { controlClient, controlSocketPath, type ControlClient } from './control.js';

const BIN = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const WAIT = { timeout: 15_000, interval: 25 };
const USER = 'u1';
const MANIFEST: CapabilityManifest = { version: 1, files: 'workspace', network: { allow: [] }, shell: 'none', tools: [], skills: [], maxPermission: 'write' };
const JSON_HEADERS = { 'content-type': 'application/json' };

/** Only the testkit fake runtime (`config.runtimes.extra`): no real runtime is probed. */
const CONFIG = {
  runtimes: { claude: { enabled: false }, codex: { enabled: false }, acp: [], extra: [{ id: 'fake', module: '@uncage/testkit/fake-runtime' }] },
};

let home: string;
let ctx: CliContext;
let nh: NodeHub | undefined;
let daemon: Daemon | undefined;
let clients: ControlClient[] = [];
let children: ChildProcess[] = [];
const windows = process.platform === 'win32';

function stopTestAgent(child: ChildProcess, signal: 'SIGKILL' | 'SIGTERM'): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (windows && child.pid !== undefined) {
    spawnSync(systemTool('taskkill'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill(signal);
  }
}
const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
const logger: AgentLogger = Object.fromEntries(
  (['debug', 'info', 'warn', 'error'] as const).map((level) => [level, (msg: string, fields?: Record<string, unknown>) => void logs.push({ level, msg, ...(fields && { fields }) })]),
) as AgentLogger;

beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-dmn-')));
  await mkdir(join(home, '.uncage'), { recursive: true });
  await writeFile(configFile(home), JSON.stringify(CONFIG));
  ctx = await openContext({ home, env: { UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: '1' } });
  logs.length = 0;
});

afterEach(async () => {
  for (const c of clients) c.close();
  clients = [];
  for (const c of children) stopTestAgent(c, 'SIGKILL');
  children = [];
  await daemon?.stop();
  daemon = undefined;
  await nh?.close();
  nh = undefined;
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

async function hub(capabilities: CapabilityManifest = MANIFEST): Promise<NodeHub> {
  nh = await startNodeHub({ capabilities, longPollMs: 300, pollIntervalMs: 50 });
  return nh;
}

/** What `uncage connect` leaves behind: the token, the signed grant and the `sites.json` entry. */
async function registerSite(hubUrl: string, token: string, o: { grant?: boolean; local?: boolean } = {}): Promise<string> {
  const key = siteKey(hubUrl);
  // The grant's origin names the site key (the hub is served from 127.0.0.1 here).
  const origin = new URL(hubUrl).origin;
  await ctx.secrets.set(tokenAccount(key), token);
  if (o.grant !== false) await ctx.grants.save(key, { siteOrigin: origin, manifest: MANIFEST, manifestHash: await manifestHash(MANIFEST), acceptedAt: new Date().toISOString() });
  const sites = [...(await listSites(home)), { siteKey: key, origin, hubUrl, machineId: 'm1', connectedAt: new Date().toISOString(), ...(o.local && { local: true }) }];
  await writeFile(sitesFile(home), JSON.stringify({ sites }), { mode: 0o600 });
  return key;
}

async function start(o: { watch?: boolean; localSites?: string[] } = {}): Promise<Daemon> {
  daemon = await startDaemon({
    ctx,
    foreground: true,
    logger,
    ...(o.localSites && { localSites: o.localSites }),
    test: { sandbox: 'weak', link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 }, notify: async () => undefined, watch: o.watch ?? false },
  });
  return daemon;
}

async function client(): Promise<ControlClient> {
  const c = await controlClient(home);
  if (!c) throw new Error('no daemon answers on the control socket');
  clients.push(c);
  return c;
}

const siteState = (d: Daemon, key: string) => d.status().sites.find((s) => s.site === key)?.state;

/** `uncage agent --foreground` from the built bin, in `home`; its exit code and stderr. */
function spawnAgent(env: Record<string, string> = {}): { child: ChildProcess; exited: Promise<{ code: number | null; stderr: string }> } {
  const child = spawn(process.execPath, [BIN, 'agent', '--foreground'], {
    env: { ...process.env, UNCAGE_HOME: home, UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  child.stdout!.resume();
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => child.once('exit', (code) => resolve({ code, stderr })));
  return { child, exited };
}

describe('the agent daemon', () => {
  it('a second daemon exits with already_running and the holder pid', async () => {
    await start();
    // In this process.
    await expect(startDaemon({ ctx, foreground: true, logger, test: { sandbox: 'weak', watch: false } })).rejects.toMatchObject({
      code: 'already_running',
      message: expect.stringContaining(`pid ${process.pid}`),
    });
    // From another process (the real command).
    const second = spawnAgent();
    const { code, stderr } = await second.exited;
    expect(code).toBe(1);
    expect(stderr).toContain(`Another Uncage agent is already running for this computer (pid ${process.pid})`);
    // The first daemon still answers.
    expect(((await (await client()).call('status')) as DaemonStatus).pid).toBe(process.pid);
  });

  it('reload hot-adds a site registered by another process', async () => {
    const n = await hub();
    const d = await start();
    expect(d.status().sites).toEqual([]);
    const c = await client();
    // `uncage connect` in another process registered a site, then asks the daemon to reload.
    const key = await registerSite(n.urls[0]!, n.harness.machineToken);
    expect(await c.call('reload')).toEqual({ added: [key], removed: [] });
    await vi.waitFor(() => expect(siteState(d, key)).toBe('online'), WAIT);
    const st = (await c.call('status')) as DaemonStatus;
    expect(st.sites.map((s) => s.site)).toEqual([key]);
    expect(st.runtimes.map((r) => r.id)).toEqual(['fake']);
    // Nothing changed: nothing to do.
    expect(await c.call('reload')).toEqual({ added: [], removed: [] });
    // Forgotten by another process: the link stops.
    await writeFile(sitesFile(home), JSON.stringify({ sites: [] }));
    expect(await c.call('reload')).toEqual({ added: [], removed: [key] });
    expect(d.status().sites).toEqual([]);
  });

  it('the background daemon never links a Local Mode entry; only the serve that names it does', async () => {
    // Something else took the port after serve stopped: it must never see this computer's token.
    const seen: string[] = [];
    const squatter = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', () => r()));
    try {
      const squatUrl = `http://127.0.0.1:${(squatter.address() as AddressInfo).port}/uncage`;
      const key = await registerSite(squatUrl, 'machine-token-of-this-computer', { local: true });
      const d = await start({ watch: true });
      expect(d.status().sites).toEqual([]);
      expect(await (await client()).call('reload')).toEqual({ added: [], removed: [] });
      // A sites.json change (the watcher) does not link it either.
      await writeFile(sitesFile(home), await readFile(sitesFile(home), 'utf8'));
      await new Promise((r) => setTimeout(r, 500));
      expect(d.status().sites).toEqual([]);
      expect(seen).toEqual([]);
      expect((await listSites(home)).map((e) => [e.siteKey, e.local])).toEqual([[key, true]]);
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
    await daemon?.stop();
    daemon = undefined;
    for (const c of clients) c.close();
    clients = [];
    await writeFile(sitesFile(home), JSON.stringify({ sites: [] }));

    // `uncage serve` names its own local site: linked.
    const n = await hub();
    const key = await registerSite(n.urls[0]!, n.harness.machineToken, { local: true });
    const s2 = await start({ localSites: [key] });
    await vi.waitFor(() => expect(siteState(s2, key)).toBe('online'), WAIT);
  });

  it('a site written to sites.json is linked without a reload call (watcher)', async () => {
    const n = await hub();
    const d = await start({ watch: true });
    const key = await registerSite(n.urls[0]!, n.harness.machineToken);
    await vi.waitFor(() => expect(siteState(d, key)).toBe('online'), WAIT);
  });

  it('control socket revoke while a run is active', async () => {
    const n = await hub();
    const h = n.harness;
    const key = await registerSite(n.urls[0]!, h.machineToken);
    const d = await start();
    await vi.waitFor(() => expect(siteState(d, key)).toBe('online'), WAIT);

    // A browser starts a run that streams until it is stopped.
    const browser = h.fetchAs(USER);
    const post = (path: string, body: unknown) => browser(`${h.baseUrl}${path}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
    const created = await post('/api/sessions', { machineId: h.machineId, runtime: 'fake' });
    expect(created.status).toBe(201);
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    await vi.waitFor(async () => expect((await h.store.tx((t) => t.getSession(sessionId)))?.status).toBe('ready'), WAIT);
    const started = await post(`/api/sessions/${sessionId}/runs`, { prompt: 'slow', idempotencyKey: 'k1' });
    expect(started.status).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await vi.waitFor(async () => expect((await h.store.tx((t) => t.getRun(runId)))?.state).toBe('running'), WAIT);
    await vi.waitFor(() => expect(d.status().sites[0]?.activeRuns).toBe(1), WAIT);
    expect(existsSync(siteDir(home, key))).toBe(true);

    // `uncage sites revoke` in another process.
    const c = await client();
    expect(await c.call('revoke', { siteKey: key })).toEqual({ revoked: key });

    // The link stopped first: its run was reported incomplete (agent_stopped) while the token still worked...
    expect((await h.store.tx((t) => t.getRun(runId)))?.state).toBe('incomplete');
    const events = (await h.store.tx((t) => t.readEvents(sessionId, 0, 10_000))) as HubEvent[];
    expect(events.find((e) => e.type === 'run.incomplete')?.payload).toMatchObject({ runId, reason: 'agent_stopped' });
    // ...then the hub was told (machine revoked) and the site forgotten here.
    expect((await h.store.tx((t) => t.getMachine(h.machineId)))?.revokedAt).toBeTruthy();
    expect(existsSync(siteDir(home, key))).toBe(false);
    expect(existsSync(grantFile(home, key))).toBe(false);
    expect(await ctx.secrets.get(tokenAccount(key))).toBeNull();
    expect(await listSites(home)).toEqual([]);
    expect(d.status().sites).toEqual([]);
  });

  it('accept: an accepted grant answers accepted; an unknown site fails with the reason', async () => {
    const n = await hub();
    const key = await registerSite(n.urls[0]!, n.harness.machineToken);
    await start();
    const c = await client();
    expect(await c.call('accept', { siteKey: key, acceptHash: await manifestHash(MANIFEST) })).toEqual({ outcome: 'accepted' });
    await expect(c.call('accept', { siteKey: 'other.test' })).rejects.toMatchObject({ message: 'This computer is not connected to other.test' });
    await expect(c.call('revoke', {})).rejects.toMatchObject({ code: 'bad_request' });
    // The debug op exists only under UNCAGE_TEST=1 (not set in this process).
    await expect(c.call('debug.env')).rejects.toMatchObject({ code: 'unknown_op' });
  });

  it('accept: a pending manifest is accepted through the control op only with its exact hash', async () => {
    const n = await hub();
    const h = n.harness;
    // Connected, but the manifest was never accepted (a site with a pending grant still links).
    const key = await registerSite(n.urls[0]!, h.machineToken, { grant: false });
    const d = await start();
    await vi.waitFor(() => expect(siteState(d, key)).toBe('online'), WAIT);
    await vi.waitFor(async () => expect(await ctx.grants.getPending(key)).not.toBeNull(), WAIT);
    const hash = await manifestHash(MANIFEST);
    expect((await ctx.grants.getPending(key))?.manifestHash).toBe(hash);

    // Until it is accepted, the site's sessions are refused.
    const browser = h.fetchAs(USER);
    const post = (path: string, body: unknown) => browser(`${h.baseUrl}${path}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
    const sessionStatus = async (id: string) => (await h.store.tx((t) => t.getSession(id)))?.status;
    const newSession = async () => ((await (await post('/api/sessions', { machineId: h.machineId, runtime: 'fake' })).json()) as { session: { id: string } }).session.id;
    const refused = await newSession();
    await vi.waitFor(async () => expect(await sessionStatus(refused)).not.toBe('creating'), WAIT);
    expect(await sessionStatus(refused)).not.toBe('ready');

    const c = await client();
    // A wrong hash or none: nothing is accepted.
    expect(await c.call('accept', { siteKey: key, acceptHash: 'f'.repeat(64) })).toEqual({ outcome: 'pending' });
    expect(await c.call('accept', { siteKey: key })).toEqual({ outcome: 'pending' });
    expect(await ctx.grants.get(key)).toBeNull();
    expect(await ctx.grants.getPending(key)).not.toBeNull();

    // Exactly the pending manifest's hash: the grant is saved and the pending manifest cleared.
    expect(await c.call('accept', { siteKey: key, acceptHash: hash })).toEqual({ outcome: 'accepted' });
    expect((await ctx.grants.get(key))?.manifestHash).toBe(hash);
    expect(await ctx.grants.getPending(key)).toBeNull();
    expect(siteState(d, key)).toBe('online');

    // Runs are allowed now.
    const ok = await newSession();
    await vi.waitFor(async () => expect(await sessionStatus(ok)).toBe('ready'), WAIT);
    const started = await post(`/api/sessions/${ok}/runs`, { prompt: 'simple', idempotencyKey: 'k1' });
    expect(started.status).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await vi.waitFor(async () => expect((await h.store.tx((t) => t.getRun(runId)))?.state).toBe('completed'), WAIT);
  });

  it('a revoke that fails after the link stopped links the site again and returns the error', async () => {
    // A hub nobody answers: the hub revoke is best-effort, the local delete then fails.
    const key = await registerSite('http://127.0.0.1:9/hub', 'tok-1');
    const d = await start();
    expect(d.status().sites.map((s) => s.site)).toEqual([key]);
    const del = vi.spyOn(ctx.secrets, 'delete').mockRejectedValueOnce(new Error('the keychain is locked'));
    const c = await client();
    await expect(c.call('revoke', { siteKey: key })).rejects.toMatchObject({ message: 'the keychain is locked' });
    expect(del).toHaveBeenCalled();
    // Still connected here, and linked again.
    expect((await listSites(home)).map((s) => s.siteKey)).toEqual([key]);
    expect(d.status().sites.map((s) => s.site)).toEqual([key]);
  });

  it.skipIf(windows)('the daemon refuses to start on Unix without process.execve', async () => {
    await expect(reexecDaemon({ home, config: ctx.config, execve: null })).rejects.toMatchObject({
      code: 'node_too_old',
      message: expect.stringContaining('Node 22.15.0 or later'),
    });
    await expect(runDaemon({ ctx, foreground: true, logger, test: { sandbox: 'weak', watch: false, execve: null } })).rejects.toMatchObject({ code: 'node_too_old' });
    // Nothing was started.
    expect(existsSync(controlSocketPath(home))).toBe(false);
    expect(await controlClient(home)).toBeNull();
  });

  it('daemon launches with a minimal env', async () => {
    const agent = spawnAgent({ SECRET_X: '1', UNCAGE_LOG_LEVEL: 'debug' });
    let c: ControlClient | null = null;
    await vi.waitFor(async () => {
      c = await controlClient(home);
      expect(c).not.toBeNull();
      await c!.call('status');
    }, WAIT);
    clients.push(c!);
    const st = (await c!.call('status')) as DaemonStatus;
    if (windows) expect(st.pid).not.toBe(agent.child.pid);
    else expect(st.pid).toBe(agent.child.pid);
    expect(st.minimalEnv).toBe(true);
    const { names } = (await c!.call('debug.env')) as { names: string[] };
    expect(names).not.toContain('SECRET_X');
    expect(names).toContain('UNCAGE_HOME');
    expect(names).toContain('UNCAGE_MINIMAL_ENV');
    expect(names).toContain('PATH');

    // SIGTERM: the agent stops, the socket is removed, exit 0.
    stopTestAgent(agent.child, 'SIGTERM');
    const { code, stderr } = await agent.exited;
    if (windows) expect(code).not.toBe(0);
    else {
      expect(code).toBe(0);
      expect(stderr).toContain('"msg":"stopping"');
    }
    expect(existsSync(controlSocketPath(home))).toBe(false);
  });
});
