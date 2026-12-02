import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHub, hashToken } from '@uncage/hub';
import { pgliteHubStore } from '@uncage/hub/node';
import { KILL_GRACE_MS, killTreeAfter, spawnRun, waitExit, STOP_WAIT_MS } from '@uncage/protocol/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentDir, siteDir, siteKey } from './paths.js';
import { defaultRunEnvironment } from './runtime/environment.js';
import { scriptedRuntime } from './runtime/test-support.js';
import type { SiteLinkOptions } from './site-link.js';

const made = vi.hoisted(() => [] as SiteLinkOptions[]);
/** The options of every `SiteLink.start()` call, in order. */
const starts = vi.hoisted(() => [] as unknown[]);
vi.mock('./site-link.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./site-link.js')>();
  return {
    SiteLink: class extends orig.SiteLink {
      constructor(o: SiteLinkOptions) {
        super(o);
        made.push(o);
      }
      override start(o?: { sweepRuns?: boolean }): Promise<void> {
        starts.push(o);
        return super.start(o);
      }
    },
  };
});

const { createAgent } = await import('./agent.js');
const { unrestrictedGrantGuard } = await import('./grants.js');

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => {});
  made.length = 0;
  starts.length = 0;
});

const PUBLIC = 'https://site.test';
const HUB_URL = `${PUBLIC}/uncage`;
const TOKEN = 'machine-token-1';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A hub (PGlite) with machine `m1` (token `TOKEN`) for user `u1`. */
async function startHub() {
  const store = await pgliteHubStore({});
  const hub = createHub({
    publicUrl: PUBLIC,
    store,
    getUser: async (req) => (req.headers.get('x-user') ? { id: req.headers.get('x-user')! } : null),
    longPollMs: 200,
  });
  const now = new Date().toISOString();
  const tokenHash = await hashToken(TOKEN);
  await store.tx((t) =>
    t.insertMachine({ id: 'm1', userId: 'u1', tokenHash, name: 'box', os: 'linux', agentVersion: '1.0.0', protocol: [1, 0], createdAt: now, lastSeenAt: now }),
  );
  const fetch: typeof globalThis.fetch = async (input, init) => (await hub.handle(new Request(input, init))) ?? new Response('not found', { status: 404 });
  const api = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await hub.handle(
      new Request(`${HUB_URL}/api${path}`, {
        method,
        headers: { 'x-user': 'u1', ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    if (!res || res.status >= 300) throw new Error(`${method} ${path}: ${res?.status} ${await res?.text()}`);
    return (await res.json()) as Record<string, unknown>;
  };
  closers.push(async () => {
    await hub.close();
    await store.close();
  });
  return { store, fetch, api };
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/** A pid that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(c, 'exit');
  return c.pid!;
}

describe('createAgent', () => {
  it('createAgent passes fetch, outbox and logger to each link', () => {
    const fetch: typeof globalThis.fetch = async () => new Response(null);
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const outbox = { maxBytes: 4096, maxAgeMs: 1000 };
    const grants = unrestrictedGrantGuard();
    createAgent({
      home: '/tmp/uncage-agent-test',
      sites: [
        { hubUrl: 'https://a.test/uncage', token: 'ta' },
        { hubUrl: 'https://b.test/uncage', token: 'tb', transport: 'ws' },
      ],
      runtimes: [],
      grants,
      fetch,
      outbox,
      logger,
      link: { backoff: { minMs: 1, maxMs: 2 }, flushDelayMs: 3 },
    });
    expect(made).toHaveLength(2);
    for (const [i, o] of made.entries()) {
      expect(o.site.hubUrl).toBe(i === 0 ? 'https://a.test/uncage' : 'https://b.test/uncage');
      expect(o.fetch).toBe(fetch);
      expect(o.outbox).toBe(outbox);
      expect(o.logger).toBe(logger);
      expect(o.guard).toBe(grants);
      expect(o.home).toBe('/tmp/uncage-agent-test');
      expect(o.backoff).toEqual({ minMs: 1, maxMs: 2 });
      expect(o.flushDelayMs).toBe(3);
    }
    expect(made[0]!.registry).toBe(made[1]!.registry);
    // Default: the sandboxed environment, shared by every site; without a grant store no site has a grant.
    expect(made[0]!.environment).toBe(made[1]!.environment);
    expect(made[0]!.environment?.sandboxKind).toBeTypeOf('function');
    expect(made[0]!.environment?.siteShell('a.test')).toBe('none');
  });
});

describe('createAgent: stop waits for backends', () => {
  it(
    'stop() returns only after a SIGTERM-ignoring backend is dead',
    async () => {
      const th = await startHub();
      let pid: number | undefined;
      let listening!: () => void;
      const backendUp = new Promise<void>((r) => (listening = r));
      // Like the adapters: on abort, the backend gets SIGTERM after KILL_GRACE_MS and SIGKILL after
      // another KILL_GRACE_MS; the iterator ends only once the backend has exited.
      const rt = scriptedRuntime('fake', async function* (input, ctx) {
        const child = spawnRun(
          { file: process.execPath, args: ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"] },
          { cwd: input.exec.workspace, env: {}, wrap: null },
        );
        pid = child.pid;
        await once(child.stdout!, 'data');
        child.stdout!.resume();
        const onAbort = () => killTreeAfter(child, KILL_GRACE_MS);
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        if (ctx.signal.aborted) onAbort();
        listening();
        try {
          yield { type: 'message.started', messageId: 'm' };
          await waitExit(child, 60_000);
        } finally {
          ctx.signal.removeEventListener('abort', onAbort);
          await waitExit(child, STOP_WAIT_MS);
        }
      });
      const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
      const agent = createAgent({
        home,
        sites: [{ hubUrl: HUB_URL, token: TOKEN, transport: 'http' }],
        runtimes: [{ id: 'fake', load: async () => rt }],
        // The backend is a bare `node -e` in this process's tree: no OS sandbox to confine it.
        environment: defaultRunEnvironment({ home }),
        grants: unrestrictedGrantGuard(),
        fetch: th.fetch,
        logger: quiet,
        link: { backoff: { minMs: 10, maxMs: 50 }, flushDelayMs: 5 },
      });
      closers.push(() => agent.stop());
      await agent.start();
      const { session } = (await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' })) as { session: { id: string } };
      await expect.poll(async () => (await th.store.tx((t) => t.getSession(session.id)))?.status, { timeout: 4000 }).toBe('ready');
      const { run } = (await th.api('POST', `/sessions/${session.id}/runs`, { prompt: 'hello', idempotencyKey: 'k1' })) as { run: { id: string } };
      await expect.poll(async () => (await th.store.tx((t) => t.getRun(run.id)))?.state, { timeout: 4000 }).toBe('running');
      // The backend is up and ignores SIGTERM; the runtime listens for the abort.
      await backendUp;
      expect(pid).toBeDefined();
      await agent.stop();
      expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    },
    20_000,
  );
});

describe('createAgent: agent lock and run dir sweep', () => {
  const site = { hubUrl: HUB_URL, token: TOKEN, transport: 'http' as const };
  /** A fetch that never connects: the link keeps retrying in the background. */
  const offline: typeof globalThis.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const agentOn = (home: string) =>
    createAgent({ home, sites: [site], runtimes: [], grants: unrestrictedGrantGuard(), fetch: offline, logger: quiet, link: { backoff: { minMs: 50, maxMs: 100 } } });
  const lockFile = (home: string) => join(agentDir(home), 'agent.lock');
  const leftover = async (home: string) => {
    const dir = join(siteDir(home, siteKey(HUB_URL)), 'runs', 'left-by-crash');
    await mkdir(dir, { recursive: true });
    return dir;
  };

  it('start takes the lock and sweeps; stop releases the lock', async () => {
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const dir = await leftover(home);
    const agent = agentOn(home);
    closers.push(() => agent.stop());
    await agent.start();
    expect(readFileSync(lockFile(home), 'utf8').split(' ')[0]).toBe(String(process.pid));
    expect(starts).toEqual([{ sweepRuns: true }]);
    expect(existsSync(dir)).toBe(false);
    await agent.stop();
    expect(existsSync(lockFile(home))).toBe(false);
  });

  it('a lock held by another live process: start does not sweep', async () => {
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const dir = await leftover(home);
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    closers.push(async () => void other.kill('SIGKILL'));
    await mkdir(agentDir(home), { recursive: true });
    await writeFile(lockFile(home), `${other.pid}\n`);
    const agent = agentOn(home);
    closers.push(() => agent.stop());
    await agent.start();
    expect(starts).toEqual([{ sweepRuns: false }]);
    expect(existsSync(dir)).toBe(true);
    await agent.stop();
    // Not ours: left in place.
    expect(readFileSync(lockFile(home), 'utf8').trim()).toBe(String(other.pid));
  });

  it('a stale lock (its process is gone) is taken over', async () => {
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const dir = await leftover(home);
    await mkdir(agentDir(home), { recursive: true });
    const pid = await deadPid();
    expect(isAlive(pid)).toBe(false);
    await writeFile(lockFile(home), `${pid}\n`);
    const agent = agentOn(home);
    closers.push(() => agent.stop());
    await agent.start();
    expect(starts).toEqual([{ sweepRuns: true }]);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(lockFile(home), 'utf8').split(' ')[0]).toBe(String(process.pid));
  });

  it('start removes bwrap socket dirs a crashed agent left in the temp dir (review B12)', async () => {
    const dead = join(tmpdir(), `uncage-bw-${await deadPid()}-AbC123`);
    const live = join(tmpdir(), `uncage-bw-${process.pid}-XyZ789`);
    await mkdir(dead, { recursive: true });
    await writeFile(join(dead, 'proxy'), '');
    await mkdir(live, { recursive: true });
    closers.push(async () => void (await import('node:fs/promises')).rm(live, { recursive: true, force: true }));
    const agent = agentOn(await mkdtemp(join(tmpdir(), 'uncage-agent-')));
    closers.push(() => agent.stop());
    await agent.start();
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it('two agents in one process on the same home: only the first sweeps', async () => {
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const a = agentOn(home);
    closers.push(() => a.stop());
    await a.start();
    const dir = await leftover(home);
    const b = agentOn(home);
    closers.push(() => b.stop());
    await b.start();
    expect(starts).toEqual([{ sweepRuns: true }, { sweepRuns: false }]);
    expect(existsSync(dir)).toBe(true);
    await b.stop();
    expect(existsSync(lockFile(home))).toBe(true);
    await a.stop();
    expect(existsSync(lockFile(home))).toBe(false);
  });
});

describe('createAgent: sites at runtime', () => {
  /** A runtime that ends each run at once, or holds it until aborted when `hold` is set. */
  const runtime = (o: { hold?: boolean } = {}) =>
    scriptedRuntime('fake', async function* (_input, ctx) {
      yield { type: 'message.started', messageId: 'm' };
      if (o.hold) {
        await new Promise<void>((r) => (ctx.signal.aborted ? r() : ctx.signal.addEventListener('abort', () => r(), { once: true })));
        return;
      }
      yield { type: 'message.completed', messageId: 'm', text: 'hi' };
      yield { type: 'run.ended', outcome: 'completed' };
    });

  const agentWith = async (th: Awaited<ReturnType<typeof startHub>>, rt: ReturnType<typeof runtime>, sites = [] as { hubUrl: string; token: string; transport: 'http' }[]) => {
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const calls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push(new Request(input, init).url);
      return th.fetch(input, init);
    };
    const agent = createAgent({
      home,
      sites,
      runtimes: [{ id: 'fake', load: async () => rt }],
      environment: defaultRunEnvironment({ home }),
      grants: unrestrictedGrantGuard(),
      fetch,
      logger: quiet,
      link: { backoff: { minMs: 10, maxMs: 50 }, flushDelayMs: 5 },
    });
    closers.push(() => agent.stop());
    return { agent, calls, home };
  };
  const site = { hubUrl: HUB_URL, token: TOKEN, transport: 'http' as const };

  it('addSite starts a link while running', async () => {
    const th = await startHub();
    const { agent } = await agentWith(th, runtime());
    await agent.start();
    expect(agent.status()).toEqual([]);
    await agent.addSite(site);
    expect(agent.status().map((s) => s.site)).toEqual([siteKey(HUB_URL)]);
    const { session } = (await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' })) as { session: { id: string } };
    await expect.poll(async () => (await th.store.tx((t) => t.getSession(session.id)))?.status, { timeout: 4000 }).toBe('ready');
    const { run } = (await th.api('POST', `/sessions/${session.id}/runs`, { prompt: 'hello', idempotencyKey: 'k1' })) as { run: { id: string } };
    await expect.poll(async () => (await th.store.tx((t) => t.getRun(run.id)))?.state, { timeout: 4000 }).toBe('completed');
    expect(agent.status()[0]?.state).toBe('online');
  });

  it('addSite rejects a duplicate siteKey', async () => {
    const th = await startHub();
    const { agent } = await agentWith(th, runtime(), [site]);
    await agent.start();
    await expect(agent.addSite({ ...site, hubUrl: `${PUBLIC}/other` })).rejects.toMatchObject({ code: 'already_running' });
    expect(agent.status()).toHaveLength(1);
    await agent.stop();
    await expect(agent.addSite({ hubUrl: 'https://b.test/uncage', token: 't' })).rejects.toMatchObject({ code: 'stopped' });
  });

  it('addSite replaces a link the hub revoked (a re-pair, review M2)', async () => {
    const th = await startHub();
    const { agent } = await agentWith(th, runtime(), [{ ...site, token: 'not-the-token' }]);
    await agent.start();
    await expect.poll(() => agent.status()[0]?.state, { timeout: 4000 }).toBe('revoked');
    await agent.addSite(site);
    expect(agent.status()).toHaveLength(1);
    await expect.poll(() => agent.status()[0]?.state, { timeout: 4000 }).toBe('online');
  });

  it('removeSite ends active runs incomplete and stops the link', async () => {
    const th = await startHub();
    const { agent, calls } = await agentWith(th, runtime({ hold: true }), [site]);
    await agent.start();
    const { session } = (await th.api('POST', '/sessions', { machineId: 'm1', runtime: 'fake' })) as { session: { id: string } };
    await expect.poll(async () => (await th.store.tx((t) => t.getSession(session.id)))?.status, { timeout: 4000 }).toBe('ready');
    const { run } = (await th.api('POST', `/sessions/${session.id}/runs`, { prompt: 'hello', idempotencyKey: 'k1' })) as { run: { id: string } };
    await expect.poll(() => agent.status()[0]?.activeRuns, { timeout: 4000 }).toBe(1);
    await agent.removeSite(siteKey(HUB_URL));
    expect(agent.status()).toEqual([]);
    expect((await th.store.tx((t) => t.getRun(run.id)))?.state).toBe('incomplete');
    const events = await th.store.tx((t) => t.readEvents(session.id, 0, 1000));
    expect(events.find((e) => e.type === 'run.incomplete')?.payload).toMatchObject({ reason: 'agent_stopped' });
    // No further hub calls once removed.
    const n = calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(calls.length).toBe(n);
    // Unknown keys are a no-op.
    await agent.removeSite('nope.test');
  });
});

describe('createAgent: one guard from the grant store (review A12)', () => {
  it('builds its guard from grantStore and refuses a separate guard', async () => {
    const { GrantStore } = await import('./trust/grant-store.js');
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const store = new GrantStore({ home, key: { keyId: 'k', sign: () => 's', verify: () => false } });
    expect(() =>
      createAgent({ home, sites: [], runtimes: [], grants: unrestrictedGrantGuard(), grantStore: store }),
    ).toThrow('either grants or grantStore');
    expect(() => createAgent({ home, sites: [], runtimes: [] })).toThrow('needs grants or grantStore');
    createAgent({ home, sites: [{ hubUrl: 'https://a.test/uncage', token: 't' }], runtimes: [], grantStore: store });
    const guard = made[0]!.guard as { status?: unknown; refresh?: unknown };
    // The grant-backed guard (it reports and re-reads grants), not an unrestricted one.
    expect(guard.status).toBeTypeOf('function');
    expect(guard.refresh).toBeTypeOf('function');
    expect(await made[0]!.guard.check('a.test', { kind: 'command', op: 'startRun', runtime: 'fake', permission: 'read' })).toMatchObject({ allow: false, code: 'grant_pending' });
  });

  it('the built guard allows the model hosts each loaded runtime declares (review B6, M3)', async () => {
    const { GrantStore } = await import('./trust/grant-store.js');
    const { loadSigningKey } = await import('./trust/signing.js');
    const { fileSecretStore } = await import('./secrets/file.js');
    const { manifestHash } = await import('@uncage/protocol');
    const home = await mkdtemp(join(tmpdir(), 'uncage-agent-'));
    const store = new GrantStore({ home, key: await loadSigningKey(fileSecretStore(home)) });
    const manifest = {
      version: 1 as const,
      files: 'workspace' as const,
      network: { allow: ['api.site.test'] },
      shell: 'workspace' as const,
      tools: [],
      skills: [],
      runtimes: ['modelrt'],
      maxPermission: 'write' as const,
    };
    await store.save('a.test', { siteOrigin: 'https://a.test', manifest, manifestHash: await manifestHash(manifest), acceptedAt: new Date().toISOString() });
    const base = scriptedRuntime('modelrt', async function* () {});
    const rt = { ...base, meta: { ...base.meta, modelHosts: ['api.model.test'] } };
    const agent = createAgent({
      home,
      sites: [{ hubUrl: 'https://a.test/uncage', token: 't' }],
      runtimes: [{ id: 'modelrt', load: async () => rt }],
      environment: defaultRunEnvironment({ home }),
      grantStore: store,
      fetch: async () => new Response('down', { status: 503 }),
      logger: quiet,
      link: { backoff: { minMs: 1000, maxMs: 2000 } },
    });
    closers.push(() => agent.stop());
    await agent.start();
    const ids = { sessionId: 's1', runId: 'r1' };
    const net = (host: string, runtime = 'modelrt') => made[0]!.guard.check('a.test', { kind: 'runtimeAction', category: 'network', runtime, ...ids, target: { host } }, { origin: 'https://a.test' });
    expect(await net('api.model.test')).toMatchObject({ allow: true });
    expect(await net('api.site.test')).toMatchObject({ allow: true });
    expect(await net('evil.test')).toMatchObject({ allow: false });
    // Another runtime does not get this one's model hosts.
    expect(await net('api.model.test', 'other')).toMatchObject({ allow: false });
  });
});

describe('createAgent: workspaceOf (uncage serve --workspace)', () => {
  it('the guard, the default environment and the run dirs use the mapped workspace; home and denied trees are refused', async () => {
    const { realpathSync } = await import('node:fs');
    const { GrantStore } = await import('./trust/grant-store.js');
    const { loadSigningKey } = await import('./trust/signing.js');
    const { fileSecretStore } = await import('./secrets/file.js');
    const { manifestHash } = await import('@uncage/protocol');
    const { TEST_CAPABILITIES } = await import('./runtime/test-support.js');
    const home = realpathSync.native(await mkdtemp(join(tmpdir(), 'uncage-agent-')));
    const custom = join(realpathSync.native(await mkdtemp(join(tmpdir(), 'uncage-ws-'))), 'project');
    const store = new GrantStore({ home, key: await loadSigningKey(fileSecretStore(home)) });
    const manifest = { version: 1 as const, files: 'workspace' as const, network: { allow: [] }, shell: 'workspace' as const, tools: [], skills: [], maxPermission: 'write' as const };
    await store.save('a.test', { siteOrigin: 'https://a.test', manifest, manifestHash: await manifestHash(manifest), acceptedAt: new Date().toISOString() });
    let mapped = custom;
    createAgent({
      home,
      sites: [{ hubUrl: 'https://a.test/uncage', token: 't' }],
      runtimes: [],
      grantStore: store,
      workspaceOf: (key) => (key === 'a.test' ? mapped : join(home, 'Uncage', key)),
      logger: quiet,
    });
    const { guard } = made[0]!;
    const ids = { sessionId: 's1', runId: 'r1' };
    const edit = (path: string) => guard.check('a.test', { kind: 'runtimeAction', category: 'edit', runtime: 'fake', ...ids, target: { path } }, { origin: 'https://a.test' });
    expect(await edit(join(custom, 'a.txt'))).toMatchObject({ allow: true });
    expect(await edit(join(home, 'Uncage', 'a.test', 'a.txt'))).toMatchObject({ allow: false, message: expect.stringContaining('outside the site workspace') });

    // The agent's default (sandboxed) environment prepares runs in the mapped dir, creating it.
    const meta = { id: 'x', displayName: 'X', stateEnv: 'X_HOME', credentialEnv: ['X_KEY'], requiredEnv: [], modelHosts: [] };
    const prepareArgs = { site: 'a.test', siteKey: 'a.test', origin: 'https://a.test', runtime: meta, caps: TEST_CAPABILITIES, sessionId: 's1', runId: 'r1', permission: 'write' as const };
    const env = defaultRunEnvironment({ home, workspaceOf: () => mapped });
    const run = await env.prepare(prepareArgs);
    expect(run.workspace).toBe(custom);
    expect(existsSync(custom)).toBe(true);
    expect(existsSync(join(home, 'Uncage', 'a.test'))).toBe(false);
    await run.cleanup();

    // Refused: the home, an ancestor of it, a denied tree or inside one, a link.
    for (const bad of [home, tmpdir() === home ? '/' : join(home, '..'), join(home, '.ssh', 'x'), join(home, 'Uncage', 'other'), join(home, '.uncage')]) {
      mapped = bad;
      await expect(env.prepare(prepareArgs), bad).rejects.toThrow(/home directory|no run may use/);
    }
    const { symlink } = await import('node:fs/promises');
    mapped = join(custom, '..', 'link');
    await symlink(join(home, '.uncage'), mapped, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(env.prepare(prepareArgs)).rejects.toThrow();
  });
});
