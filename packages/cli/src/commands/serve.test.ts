import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSites, readAudit, siteDir, takeAgentLock, type AgentLogger } from '@uncage/agent';
import { manifestHash, type HubEvent, type MachineView } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configFile } from '../config.js';
import { openContext, type CliContext } from '../context.js';
import { LOCAL_CSP } from '../serve/local-hub.js';
import { reportError } from '../output.js';
import { localManifest, serveCommand, type ServeDeps } from './serve.js';

const BIN = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const UI_DIR = fileURLToPath(new URL('../../dist/ui/', import.meta.url));
const WAIT = { timeout: 20_000, interval: 50 };
const ENV = { UNCAGE_SECRET_STORE: 'file', UNCAGE_TEST: '1' };
/** Only the testkit fake runtime (`config.runtimes.extra`): no real runtime is probed. */
const CONFIG = {
  runtimes: { claude: { enabled: false }, codex: { enabled: false }, acp: [], extra: [{ id: 'fake', module: '@uncage/testkit/fake-runtime' }] },
};
const quiet: AgentLogger = { debug() {}, info() {}, warn() {}, error() {} };

let home: string;
let ctx: CliContext;
let running: Array<{ stop: () => void; done: Promise<number> }> = [];

beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'uncage-serve-')));
  await mkdir(join(home, '.uncage'), { recursive: true });
  await writeFile(configFile(home), JSON.stringify(CONFIG));
  ctx = await openContext({ home, env: ENV });
});

afterEach(async () => {
  for (const r of running) r.stop();
  await Promise.allSettled(running.map((r) => r.done));
  running = [];
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

type Started = Parameters<NonNullable<ServeDeps['onStart']>>[0];
type Out = { out: string[]; err: string[] };

/** `uncage serve <argv>` in this process; resolves once it serves (or rejects with how it ended). */
async function serve(argv: string[], o: { opened?: string[] } = {}): Promise<{ s: Started; io: Out; stop: () => Promise<number> }> {
  const io: Out = { out: [], err: [] };
  let stop!: () => void;
  const stopped = new Promise<void>((r) => (stop = r));
  let started!: (s: Started) => void;
  const ready = new Promise<Started>((r) => (started = r));
  const d: ServeDeps = {
    env: { ...ENV, HOME: home },
    context: () => openContext({ home, env: ENV }),
    reexec: false,
    sandbox: 'weak',
    logger: quiet,
    uiDir: UI_DIR,
    daemon: { link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 }, notify: async () => undefined, watch: false },
    hubTiming: { longPollMs: 300, pollIntervalMs: 50 },
    untilStopped: () => stopped,
    onStart: (s) => started(s),
    openBrowser: async (url) => void o.opened?.push(url),
  };
  const done = serveCommand(d).run(argv, { out: (t) => io.out.push(t), err: (t) => io.err.push(t) });
  running.push({ stop, done });
  const s = await Promise.race([ready, done.then((code) => Promise.reject(new Error(`serve exited ${code}: ${io.err.join('\n')}`)))]);
  return { s, io, stop: () => (stop(), done) };
}

/** `uncage serve <argv>` that ends by itself: its exit code (errors reported as the CLI would). */
async function serveExit(argv: string[]): Promise<{ code: number; err: string }> {
  const io: Out = { out: [], err: [] };
  const d: ServeDeps = { env: { ...ENV, HOME: home }, context: () => openContext({ home, env: ENV }), reexec: false, sandbox: 'weak', logger: quiet, uiDir: UI_DIR, untilStopped: () => Promise.resolve() };
  let code: number;
  try {
    code = await serveCommand(d).run(argv, { out: (t) => io.out.push(t), err: (t) => io.err.push(t) });
  } catch (e) {
    code = reportError({ out: (t) => io.out.push(t), err: (t) => io.err.push(t) }, e);
  }
  return { code, err: io.err.join('\n') };
}

const api = (s: Started) => {
  const headers = { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' };
  return {
    get: async <T>(path: string): Promise<T> => {
      const r = await fetch(`${s.hub.hubUrl}/api${path}`, { headers });
      if (!r.ok) throw new Error(`GET ${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    },
    post: async <T>(path: string, body: unknown): Promise<T> => {
      const r = await fetch(`${s.hub.hubUrl}/api${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`POST ${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    },
  };
};

const machines = async (s: Started) => (await api(s).get<{ machines: MachineView[] }>('/machines')).machines;

/** Runs `prompt` on the local computer through the hub API; the run's final state and events. */
async function prompt(s: Started, text: string): Promise<{ state: string; events: HubEvent[] }> {
  const a = api(s);
  let machine: MachineView | undefined;
  await vi.waitFor(async () => {
    machine = (await machines(s)).find((m) => m.online && m.runtimes?.some((r) => r.id === 'fake' && r.available));
    expect(machine).toBeDefined();
  }, WAIT);
  const { session } = await a.post<{ session: { id: string } }>('/sessions', { machineId: machine!.id, runtime: 'fake' });
  await vi.waitFor(async () => expect((await s.hub.store.tx((t) => t.getSession(session.id)))?.status).toBe('ready'), WAIT);
  const { run } = await a.post<{ run: { id: string } }>(`/sessions/${session.id}/runs`, { prompt: text, idempotencyKey: `k-${text}` });
  let state = '';
  await vi.waitFor(async () => {
    state = (await s.hub.store.tx((t) => t.getRun(run.id)))?.state ?? '';
    expect(['completed', 'failed', 'incomplete', 'cancelled']).toContain(state);
  }, WAIT);
  const events = (await s.hub.store.tx((t) => t.readEvents(session.id, 0, 10_000))) as HubEvent[];
  return { state, events };
}

describe('uncage serve', () => {
  it('serve auto-pairs with a local grant and a prompt completes', async () => {
    const port = await freePort();
    const opened: string[] = [];
    const { s, io } = await serve(['--port', String(port), '--print-token'], { opened });
    const key = `127.0.0.1_${port}`;
    expect(s.siteKey).toBe(key);
    expect(s.hub.origin).toBe(`http://127.0.0.1:${port}`);

    // The local grant: exactly the flags' manifest, accepted and audited as local.
    const manifest = localManifest({ allowHosts: [], shell: 'workspace', maxPermission: 'write' });
    const grant = await ctx.grants.get(key);
    expect(grant).toMatchObject({ siteOrigin: s.hub.origin, manifest, manifestHash: await manifestHash(manifest) });
    expect(await ctx.grants.getPending(key)).toBeNull();
    const audit = await readAudit(join(siteDir(home, key), 'audit.jsonl'));
    expect(audit.filter((e) => e.action === 'grant.accepted')).toEqual([
      expect.objectContaining({ site: key, grantRef: grant!.manifestHash, detail: { via: 'local', version: 1 } }),
    ]);
    expect((await listSites(home)).map((e) => e.origin)).toEqual([s.hub.origin]);

    // The token: 0600 in the data dir, printed with --print-token, in the login link that was opened.
    const tokenFile = join(home, '.uncage', 'local', 'token');
    expect((await readFile(tokenFile, 'utf8')).trim()).toBe(s.token);
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    const printed = io.out.join('\n');
    expect(printed).toContain(`http://127.0.0.1:${port}/login?token=${s.token}`);
    expect(printed).toContain(`UNCAGE_TOKEN=${s.token}`);
    expect(opened).toEqual([`http://127.0.0.1:${port}/login?token=${s.token}`]);

    // A prompt from the browser API runs on this computer and completes.
    const { state, events } = await prompt(s, 'simple');
    expect(state).toBe('completed');
    expect(events.some((e) => e.type === 'message.completed')).toBe(true);
    // The run worked in the default workspace of the local site.
    expect(s.workspace).toBe(join(home, 'Uncage', key));
    const [m] = await machines(s);
    expect(m).toMatchObject({ connectedVia: 'ticket', grant: { state: 'accepted', hash: grant!.manifestHash } });
  });

  it('requests without the token are 401 and a foreign Origin is 403', async () => {
    const { s } = await serve(['--port', String(await freePort()), '--no-open']);
    const base = s.hub.origin;
    // No token: the API, the page and its assets are refused.
    expect((await fetch(`${base}/uncage/api/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/uncage/api/site`)).status).toBe(401);
    expect((await fetch(`${base}/`)).status).toBe(401);
    expect((await fetch(`${base}/uncage/api/sessions`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${base}/uncage/api/sessions`, { headers: { cookie: 'uncage_local=wrong' } })).status).toBe(401);
    // With it (bearer or cookie): served.
    expect((await fetch(`${base}/uncage/api/sessions`, { headers: { authorization: `Bearer ${s.token}` } })).status).toBe(200);
    expect((await fetch(`${base}/uncage/api/sessions`, { headers: { cookie: `uncage_local=${s.token}` } })).status).toBe(200);
    // A foreign Origin is refused even with the token, on reads and writes.
    const foreign = { authorization: `Bearer ${s.token}`, origin: 'https://evil.example', 'content-type': 'application/json' };
    expect((await fetch(`${base}/uncage/api/sessions`, { headers: foreign })).status).toBe(403);
    expect((await fetch(`${base}/uncage/api/pair/tickets`, { method: 'POST', headers: foreign, body: '{}' })).status).toBe(403);
    expect((await fetch(`${base}/`, { headers: { cookie: `uncage_local=${s.token}`, origin: 'http://127.0.0.1:1' } })).status).toBe(403);
    // Another Host name (DNS rebinding) is refused.
    const rebound = await new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port: s.hub.port, path: '/uncage/api/sessions', headers: { host: `evil.example:${s.hub.port}`, authorization: `Bearer ${s.token}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on('error', reject)
        .end();
    });
    expect(rebound).toBe(421);
    // The page itself, signed in: a strict CSP, no framing.
    const page = await fetch(`${base}/`, { headers: { cookie: `uncage_local=${s.token}` } });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBe(LOCAL_CSP);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const html = await page.text();
    expect(html).toContain('<div id="root">');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toMatch(/<style/);
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)![1]!;
    expect((await fetch(`${base}${asset}`)).status).toBe(401);
    expect((await fetch(`${base}${asset}`, { headers: { cookie: `uncage_local=${s.token}` } })).status).toBe(200);
    // No path escapes the page's folder.
    expect((await fetch(`${base}/..%2f..%2fpackage.json`, { headers: { cookie: `uncage_local=${s.token}` } })).status).toBe(404);
  });

  it('login link sets an HttpOnly SameSite=Strict cookie', async () => {
    const { s } = await serve(['--port', String(await freePort()), '--no-open']);
    const res = await fetch(s.hub.loginUrl, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toBe(`uncage_local=${s.token}; Path=/; HttpOnly; SameSite=Strict`);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    // The cookie it sets signs the page and the API in.
    const signed = { cookie: cookie.split(';')[0]! };
    expect((await fetch(`${s.hub.origin}/`, { headers: signed })).status).toBe(200);
    expect((await fetch(`${s.hub.hubUrl}/api/machines`, { headers: signed })).status).toBe(200);
    // A wrong or missing token sets nothing.
    for (const q of ['?token=nope', '', `?token=${s.token}x`]) {
      const bad = await fetch(`${s.hub.origin}/login${q}`, { redirect: 'manual' });
      expect(bad.status).toBe(401);
      expect(bad.headers.get('set-cookie')).toBeNull();
    }
  });

  it('restart reuses the pairing (no second machine)', async () => {
    const port = await freePort();
    const first = await serve(['--port', String(port), '--no-open']);
    const [m1] = await machines(first.s);
    const token = first.s.token;
    expect(await first.stop()).toBe(0);
    running = [];

    const second = await serve(['--port', String(port), '--no-open']);
    expect(second.s.token).toBe(token);
    const all = await machines(second.s);
    expect(all.map((m) => m.id)).toEqual([m1!.id]);
    await vi.waitFor(async () => expect((await machines(second.s))[0]?.online).toBe(true), WAIT);
    // Accepted once only.
    const audit = await readAudit(join(siteDir(home, second.s.siteKey), 'audit.jsonl'));
    expect(audit.filter((e) => e.action === 'grant.accepted')).toHaveLength(1);
    expect((await prompt(second.s, 'simple')).state).toBe('completed');
  });

  it('changed --max-permission re-accepts', async () => {
    const port = await freePort();
    const first = await serve(['--port', String(port), '--no-open']);
    const key = first.s.siteKey;
    const before = (await ctx.grants.get(key))!.manifestHash;
    await first.stop();
    running = [];

    const second = await serve(['--port', String(port), '--no-open', '--max-permission', 'read', '--shell', 'none']);
    const manifest = localManifest({ allowHosts: [], shell: 'none', maxPermission: 'read' });
    const grant = await ctx.grants.get(key);
    expect(grant?.manifest).toEqual(manifest);
    expect(grant?.manifestHash).toBe(await manifestHash(manifest));
    expect(grant?.manifestHash).not.toBe(before);
    expect(await ctx.grants.getPending(key)).toBeNull();
    // Still one computer; the new acceptance is audited as local.
    expect(await machines(second.s)).toHaveLength(1);
    const accepted = (await readAudit(join(siteDir(home, key), 'audit.jsonl'))).filter((e) => e.action === 'grant.accepted');
    expect(accepted.map((e) => e.grantRef)).toEqual([before, grant!.manifestHash]);
    // The hub learns the new grant at hello; runs work under it.
    await vi.waitFor(async () => expect((await machines(second.s))[0]?.grant).toMatchObject({ state: 'accepted', hash: grant!.manifestHash }), WAIT);
    expect((await prompt(second.s, 'simple')).state).toBe('completed');
  });

  it('--workspace maps the local site to that folder', async () => {
    const ws = join(realpathSync(await mkdtemp(join(tmpdir(), 'uncage-serve-ws-'))), 'project');
    try {
      const { s } = await serve(['--port', String(await freePort()), '--no-open', '--workspace', ws]);
      expect(s.workspace).toBe(ws);
      expect((await prompt(s, 'simple')).state).toBe('completed');
    } finally {
      await rm(join(ws, '..'), { recursive: true, force: true });
    }
  });

  it('--workspace $HOME is refused', async () => {
    for (const dir of [home, join(home, '..'), join(home, '.ssh', 'keys'), join(home, 'Documents', 'p')]) {
      const r = await serveExit(['--port', String(await freePort()), '--no-open', '--workspace', dir]);
      expect(r.code, dir).toBe(1);
      expect(r.err).toContain(`Cannot use ${dir} as the workspace`);
    }
    // Nothing was paired.
    expect(await listSites(home)).toEqual([]);
  });

  it('non-loopback --host is refused', async () => {
    for (const host of ['0.0.0.0', '192.168.1.10', 'example.com', '::']) {
      const r = await serveExit(['--host', host, '--no-open']);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`--host ${host} is refused`);
    }
    expect(await listSites(home)).toEqual([]);
  });

  it('port in use exits 1 with the hint', async () => {
    const busy: Server = createServer();
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', () => r()));
    const { port } = busy.address() as AddressInfo;
    try {
      // The real command (built bin), as a person runs it.
      const child = spawn(process.execPath, [BIN, 'serve', '--port', String(port), '--no-open'], {
        env: { ...process.env, UNCAGE_HOME: home, ...ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      child.stdout.resume();
      const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      expect(code).toBe(1);
      expect(stderr).toContain(`Port ${port} is in use; pass --port`);
    } finally {
      await new Promise<void>((r) => busy.close(() => r()));
    }
    expect(await listSites(home)).toEqual([]);
  });

  it('refuses to start while another agent holds the lock, naming uncage service stop', async () => {
    const release = await takeAgentLock(home);
    try {
      const r = await serveExit(['--port', String(await freePort()), '--no-open']);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`already running on this computer (pid ${process.pid})`);
      expect(r.err).toContain('uncage service stop');
    } finally {
      await release?.();
    }
  });

  it('--help and bad flags', async () => {
    const io: Out = { out: [], err: [] };
    expect(await serveCommand().run(['--help'], { out: (t) => io.out.push(t), err: (t) => io.err.push(t) })).toBe(0);
    expect(io.out.join('\n')).toContain('uncage serve - Local Mode');
    for (const argv of [['--port', 'x'], ['--max-permission', 'root'], ['--shell', 'bash'], ['--allow-host', 'bad host'], ['--nope']]) {
      expect((await serveExit(argv)).code, argv.join(' ')).toBe(2);
    }
  });
});
