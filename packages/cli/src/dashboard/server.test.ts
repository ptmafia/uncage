import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request } from 'node:http';
import { grantFile, listSites, siteDir, siteKey, tokenAccount } from '@uncage/agent';
import { manifestHash, type CapabilityManifest } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectCommand } from '../commands/connect.js';
import { dashboardCommand, DASHBOARD_HELP } from '../commands/dashboard.js';
import { startDaemon, type Daemon } from '../daemon/agent-daemon.js';
import { main } from '../main.js';
import { configFile } from '../config.js';
import { captureIo, cliWorld, TEST_CONFIG, TEST_MANIFEST } from '../test-site.js';
import { startDashboard, type Dashboard } from './server.js';

let w: Awaited<ReturnType<typeof cliWorld>>;
let key: string;
let dash: Dashboard;
let daemon: Daemon | undefined;
const WAIT = { timeout: 15_000, interval: 25 };
const V2: CapabilityManifest = { ...TEST_MANIFEST, version: 2, shell: 'workspace' };

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** A raw HTTP request (fetch cannot set Host or leave Origin out on purpose). */
function raw(path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: dash.port, path, method: o.method ?? 'GET', headers: { host: `127.0.0.1:${dash.port}`, ...o.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end(o.body);
  });
}

const k = () => new URL(dash.url).searchParams.get('k')!;
const self = () => `http://127.0.0.1:${dash.port}`;
const withKey = (path: string) => `${path}${path.includes('?') ? '&' : '?'}k=${k()}`;
/** A state change as the page sends it. */
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  raw(withKey(path), { method: 'POST', headers: { origin: self(), 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function connect(): Promise<string> {
  expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', await w.hash()], captureIo())).toBe(0);
  return (await listSites(w.home))[0]!.machineId;
}
const revokedOnHub = async (machineId: string) => (await w.site.store.tx((t) => t.getMachine(machineId)))?.revokedAt ?? null;

async function startDaemonHere(): Promise<Daemon> {
  daemon = await startDaemon({
    ctx: await w.context(),
    foreground: true,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    test: { sandbox: 'weak', link: { backoff: { minMs: 20, maxMs: 200 }, flushDelayMs: 5 }, notify: async () => undefined, watch: false },
  });
  return daemon;
}

beforeEach(async () => {
  w = await cliWorld();
  key = siteKey(w.site.origin);
  dash = await startDashboard({ ctx: await w.context(), deps: w.deps() });
});
afterEach(async () => {
  await dash.close();
  await daemon?.stop();
  daemon = undefined;
  await w.close();
});

describe('dashboard access', () => {
  it('serves http://127.0.0.1:<port>/?k=<32-byte token>', () => {
    expect(dash.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(k(), 'base64url').length).toBe(32);
  });

  it('request without the token is 401', async () => {
    for (const path of ['/', '/api/state', '/api/runtimes', '/favicon.ico', `/api/sites/${key}/pending`]) {
      expect((await raw(path)).status).toBe(401);
      expect((await raw(`${path}${path.includes('?') ? '&' : '?'}k=wrong`)).status).toBe(401);
    }
    expect((await raw('/', { method: 'POST', headers: { origin: self(), 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await post(`/api/sites/${key}/revoke`, { domain: '127.0.0.1' }, {})).status).not.toBe(401);
    const page = await raw(withKey('/'));
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  });

  it('foreign Host is 421/403', async () => {
    for (const host of ['evil.example', `evil.example:${dash.port}`, `localhost:${dash.port}`, '127.0.0.1', `127.0.0.1:${dash.port + 1}`]) {
      const res = await raw(withKey('/'), { headers: { host } });
      expect([421, 403]).toContain(res.status);
      expect(res.body).not.toContain('<script');
    }
    expect((await raw(withKey('/api/state'), { headers: { host: 'evil.example' } })).status).toBe(421);
  });

  it('POST without matching Origin is 403', async () => {
    const machineId = await connect();
    const path = withKey(`/api/sites/${key}/revoke`);
    const body = JSON.stringify({ domain: '127.0.0.1' });
    const json = { 'content-type': 'application/json' };
    expect((await raw(path, { method: 'POST', headers: json, body })).status).toBe(403);
    expect((await raw(path, { method: 'POST', headers: { ...json, origin: 'http://evil.example' }, body })).status).toBe(403);
    expect((await raw(path, { method: 'POST', headers: { ...json, origin: `http://127.0.0.1:${dash.port + 1}` }, body })).status).toBe(403);
    expect((await raw(path, { method: 'POST', headers: { ...json, origin: 'null' }, body })).status).toBe(403);
    // A foreign Origin is refused on reads too.
    expect((await raw(withKey('/api/state'), { headers: { origin: 'http://evil.example' } })).status).toBe(403);
    // The right Origin but no JSON body (what a form post sends).
    expect((await raw(path, { method: 'POST', headers: { origin: self(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'domain=127.0.0.1' })).status).toBe(415);
    expect((await raw(path, { method: 'POST', headers: { origin: self(), 'content-type': 'application/json' }, body: 'nope' })).status).toBe(400);
    expect((await raw(path, { method: 'POST', headers: { origin: self(), 'content-type': 'application/json' }, body: '[1]' })).status).toBe(400);
    expect((await listSites(w.home)).length).toBe(1);
    expect(await revokedOnHub(machineId)).toBeNull();
  });

  it('the page has a strict CSP with a nonce, no inline handlers and no external assets', async () => {
    const res = await raw(withKey('/'));
    const csp = String(res.headers['content-security-policy']);
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).not.toMatch(/\son[a-z]+\s*=/i);
    expect(res.body).not.toMatch(/(src|href)="(https?:)?\/\//);
    expect(res.body).not.toContain(k());
    for (const tag of res.body.match(/<(script|style)[^>]*>/g) ?? []) expect(tag).toContain(`nonce="${nonce}"`);
    // A second load gets another nonce.
    expect(String((await raw(withKey('/'))).headers['content-security-policy'])).not.toContain(nonce!);
  });
});

describe('dashboard data', () => {
  it('state lists sites with status and grant summary, the sandbox and recent activity', async () => {
    const machineId = await connect();
    const audit = [
      { at: '2026-11-25T10:00:00.000Z', site: key, runId: 'r1', action: 'run.start', grantRef: null, decision: 'allow' },
      { at: '2026-11-25T10:00:02.000Z', site: key, runId: 'r1', action: 'tool.call', grantRef: null, decision: 'deny' },
    ];
    await mkdir(siteDir(w.home, key), { recursive: true });
    await writeFile(join(siteDir(w.home, key), 'audit.jsonl'), `${audit.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const res = await raw(withKey('/api/state'));
    expect(res.status).toBe(200);
    const st = JSON.parse(res.body);
    expect(st.agent).toMatchObject({ running: false, silent: false, pid: null });
    expect(st.sandbox.kind).toBe('weak');
    expect(st.sites).toHaveLength(1);
    expect(st.sites[0]).toMatchObject({ site: key, origin: w.site.origin, domain: '127.0.0.1', status: 'offline', machineId, pending: null });
    expect(st.sites[0].grant.manifestHash).toBe(await w.hash());
    expect(st.sites[0].grant.lines.join('\n')).toContain('Cannot run commands');
    // Newest first.
    expect(st.activity).toEqual([audit[1], audit[0]]);

    const rt = JSON.parse((await raw(withKey('/api/runtimes'))).body);
    expect(rt.runtimes.map((r: { id: string }) => r.id)).toEqual(['fake']);
  });
});

describe('dashboard actions', () => {
  it('disconnect calls revoke through the daemon', async () => {
    const machineId = await connect();
    const d = await startDaemonHere();
    await d.reload();
    await vi.waitFor(() => expect(d.status().sites.find((s) => s.site === key)?.state).toBe('online'), WAIT);
    const st = JSON.parse((await raw(withKey('/api/state'))).body);
    expect(st.agent).toMatchObject({ running: true, pid: process.pid });
    expect(st.sites[0]).toMatchObject({ status: 'connected', link: { state: 'online' } });

    const removeSite = vi.spyOn(d.agent, 'removeSite');
    // A wrong or missing domain changes nothing.
    const wrong = await post(`/api/sites/${key}/revoke`, { domain: 'example.com' });
    expect(wrong.status).toBe(400);
    expect(JSON.parse(wrong.body).error.code).toBe('domain_mismatch');
    expect((await post(`/api/sites/${key}/revoke`, {})).status).toBe(400);
    expect(removeSite).not.toHaveBeenCalled();
    expect(await revokedOnHub(machineId)).toBeNull();

    const ok = await post(`/api/sites/${key}/revoke`, { domain: ' 127.0.0.1 ' });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ revoked: key, origin: w.site.origin });
    // The daemon stopped the link itself, then forgot the site and told the hub.
    expect(removeSite).toHaveBeenCalledWith(key);
    expect(d.status().sites.find((s) => s.site === key)).toBeUndefined();
    expect(await revokedOnHub(machineId)).not.toBeNull();
    const ctx = await w.context();
    expect(await ctx.secrets.get(tokenAccount(key))).toBeNull();
    expect(existsSync(grantFile(w.home, key))).toBe(false);
    expect((await post(`/api/sites/${key}/revoke`, { domain: '127.0.0.1' })).status).toBe(404);
  });

  it('disconnect without a daemon revokes here', async () => {
    const machineId = await connect();
    expect((await post(`/api/sites/${key}/revoke`, { domain: '127.0.0.1' })).status).toBe(200);
    expect(await revokedOnHub(machineId)).not.toBeNull();
    expect(await listSites(w.home)).toEqual([]);
  });

  it('accept requires the typed domain', async () => {
    await connect();
    const ctx = await w.context();
    const v1 = await w.hash();
    const v2 = await manifestHash(V2);
    expect((await raw(withKey(`/api/sites/${key}/pending`))).status).toBe(409);
    await ctx.grants.setPending(key, { manifest: V2, manifestHash: v2 });

    const st = JSON.parse((await raw(withKey('/api/state'))).body);
    expect(st.sites[0]).toMatchObject({ status: 'pending', pending: { manifestHash: v2 } });
    const p = JSON.parse((await raw(withKey(`/api/sites/${key}/pending`))).body);
    expect(p).toMatchObject({ site: key, manifestHash: v2, domain: '127.0.0.1', title: 'Allow 127.0.0.1 to use more of this computer?' });
    expect(p.lines).toContain('New: Run commands in that folder');

    for (const body of [{ manifestHash: v2 }, { manifestHash: v2, domain: 'y' }, { manifestHash: v2, domain: 'yes' }, { manifestHash: v2, domain: '127.0.0.2' }, { manifestHash: v2, domain: 1 }]) {
      const res = await post(`/api/sites/${key}/accept`, body);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error.code).toBe('domain_mismatch');
    }
    // Another manifest than the one waiting (the page showed an older one): nothing is accepted.
    expect((await post(`/api/sites/${key}/accept`, { manifestHash: v1, domain: '127.0.0.1' })).status).toBe(409);
    expect((await post(`/api/sites/${key}/accept`, { domain: '127.0.0.1' })).status).toBe(409);
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v1);
    expect((await ctx.grants.getPending(key))?.manifestHash).toBe(v2);

    const ok = await post(`/api/sites/${key}/accept`, { manifestHash: v2, domain: '127.0.0.1' });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ outcome: 'accepted', origin: w.site.origin });
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v2);
    expect(await ctx.grants.getPending(key)).toBeNull();
    expect((await post(`/api/sites/${key}/accept`, { manifestHash: v2, domain: '127.0.0.1' })).status).toBe(409);
  });

  it('accept goes through the running daemon', async () => {
    await connect();
    const d = await startDaemonHere();
    await d.reload();
    const ctx = await w.context();
    const v2 = await manifestHash(V2);
    await ctx.grants.setPending(key, { manifest: V2, manifestHash: v2 });
    expect((await post(`/api/sites/${key}/accept`, { manifestHash: v2, domain: '127.0.0.1' })).status).toBe(200);
    expect((await ctx.grants.get(key))?.manifestHash).toBe(v2);
  });

  it('unknown sites and paths', async () => {
    expect((await post('/api/sites/nope.example/revoke', { domain: 'nope.example' })).status).toBe(404);
    expect((await post('/api/sites/%E0%A4%A/revoke', { domain: 'x' })).status).toBe(400);
    expect((await post('/api/other', {})).status).toBe(404);
    expect((await raw(withKey('/api/other'))).status).toBe(404);
    expect((await raw(withKey('/'), { method: 'DELETE' })).status).toBe(405);
  });
});

describe('uncage dashboard', () => {
  it('prints the link, opens it unless --no-open, and stops when asked', async () => {
    let stop!: () => void;
    const stopped = new Promise<void>((r) => (stop = r));
    const opened: string[] = [];
    let started: Dashboard | undefined;
    const io = captureIo();
    const run = dashboardCommand({ ...w.deps({ openBrowser: async (u) => void opened.push(u) }), untilStopped: () => stopped, onStart: (d) => (started = d) }).run([], io);
    await vi.waitFor(() => expect(started).toBeDefined(), WAIT);
    expect(io.stdout[0]).toBe(`The dashboard is at ${started!.url}`);
    expect(opened).toEqual([started!.url]);
    expect((await fetch(started!.url)).status).toBe(200);
    stop();
    expect(await run).toBe(0);
    await expect(fetch(started!.url)).rejects.toThrow();

    const noOpen: string[] = [];
    let s2!: () => void;
    const p2 = new Promise<void>((r) => (s2 = r));
    const run2 = dashboardCommand({ ...w.deps({ openBrowser: async (u) => void noOpen.push(u) }), untilStopped: () => p2, onStart: () => s2() }).run(['--no-open', '--port', '0'], captureIo());
    expect(await run2).toBe(0);
    expect(noOpen).toEqual([]);
  });

  it('--port in use and bad --port values are clear errors; --help', async () => {
    await expect(dashboardCommand({ ...w.deps(), untilStopped: async () => undefined }).run(['--port', String(dash.port), '--no-open'], captureIo())).rejects.toMatchObject({
      code: 'port_in_use',
    });
    for (const p of ['-1', '70000', 'abc', '1.5']) {
      await expect(dashboardCommand(w.deps()).run(['--port', p], captureIo())).rejects.toMatchObject({ exitCode: 2 });
    }
    // dashboard.port in the config is the default.
    await writeFile(configFile(w.home), JSON.stringify({ ...TEST_CONFIG, dashboard: { port: dash.port } }));
    await expect(dashboardCommand({ ...w.deps(), untilStopped: async () => undefined }).run(['--no-open'], captureIo())).rejects.toMatchObject({ code: 'port_in_use' });
    const io = captureIo();
    expect(await main(['dashboard', '--help'], io)).toBe(0);
    expect(io.stdout[0]).toBe(DASHBOARD_HELP);
  });
});
