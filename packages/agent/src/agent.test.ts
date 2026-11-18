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
    expect(readFileSync(lockFile(home), 'utf8').trim()).toBe(String(process.pid));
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
    expect(readFileSync(lockFile(home), 'utf8').trim()).toBe(String(process.pid));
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
