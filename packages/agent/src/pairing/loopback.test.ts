import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { manifestHash, type CapabilityManifest, type PairExchangeResponse } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grantFile } from '../paths.js';
import { tokenAccount } from '../secrets/index.js';
import { PairError, type ConnectOptions } from './connect.js';
import { connectLoopback } from './loopback.js';
import { listSites } from './sites.js';
import { agentHome, SITE, startPairingHub, TEST_RUNTIMES, type PairingHub } from './test-support.js';

const MANIFEST: CapabilityManifest = {
  version: 3,
  files: 'workspace',
  network: { allow: ['api.example.net'] },
  shell: 'workspace',
  tools: [],
  skills: [],
  maxPermission: 'write',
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

/** One raw HTTP request (any Host header, a fresh connection each time). */
function raw(url: string, o: { host?: string; method?: string } = {}): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: o.method ?? 'GET', agent: false, headers: { host: o.host ?? u.host } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Sends `text` as-is over a fresh TCP connection; resolves with whatever came back (empty when the server just closed). */
function rawSocket(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.end(text));
    let got = '';
    sock.setEncoding('utf8');
    sock.on('data', (c: string) => (got += c));
    sock.on('close', () => resolve(got));
    sock.on('error', reject);
  });
}

type Opts = Omit<ConnectOptions, 'url' | 'home' | 'secrets' | 'grants' | 'fetch'> & { openBrowser: (url: string) => Promise<void>; timeoutMs?: number };
const base = (over: Partial<Opts> = {}): Opts => ({
  confirm: async () => 'accepted',
  name: 'laptop',
  os: 'darwin 25',
  runtimes: TEST_RUNTIMES,
  sandbox: 'seatbelt',
  openBrowser: async () => {},
  ...over,
});

type Seen = { page?: string; callback?: { status: number; body: string }; done?: Promise<void> };

/**
 * A browser that approves as the signed-in user and follows the redirect to the loopback callback.
 * `seen.done` settles once the browser got its answer (connect may return first).
 */
const browserFor = (h: PairingHub, seen: Seen = {}) =>
  vi.fn((url: string) => {
    seen.page = url;
    seen.done = (async () => {
      const { redirect } = await h.approve(url);
      seen.callback = await raw(redirect);
    })();
    return seen.done;
  });

describe('connectLoopback', () => {
  it('connectLoopback end to end stores the token in the secret store and a signed grant', async () => {
    const h = await hub();
    const a = await agentHome();
    const seen: Seen = {};
    const confirm = vi.fn<ConnectOptions['confirm']>(async () => 'accepted');
    const result = await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ confirm, openBrowser: browserFor(h, seen) }) });

    await seen.done;
    const hash = await manifestHash(MANIFEST);
    const [machine] = await h.machines();
    expect(result).toEqual({ status: 'connected', siteKey: 'site.test', origin: SITE, machineId: machine!.id });
    // The browser opened the site's pair page with a PKCE S256 challenge and a loopback callback.
    const page = new URL(seen.page!);
    expect(`${page.origin}${page.pathname}`).toBe(`${SITE}/uncage/pair`);
    expect(page.searchParams.get('challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(page.searchParams.get('callback')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cb$/);
    expect(page.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(seen.callback).toMatchObject({ status: 200 });
    expect(seen.callback!.body).toMatch(/You can close this tab/);
    // The user saw the site's manifest in plain language and its hash.
    expect(confirm).toHaveBeenCalledTimes(1);
    const [text, shownHash] = confirm.mock.calls[0]!;
    expect(shownHash).toBe(hash);
    expect(text.domain).toBe('site.test');
    expect(text.lines).toContain('Run commands in that folder');
    // Token in the secret store, grant signed on disk, site registered, hub told.
    expect(await a.secrets.get(tokenAccount('site.test'))).toMatch(/^umt_/);
    const grant = await a.grants.get('site.test');
    expect(grant).toMatchObject({ siteOrigin: SITE, manifest: MANIFEST, manifestHash: hash });
    expect(JSON.parse(await readFile(grantFile(a.home, 'site.test'), 'utf8'))).toHaveProperty('signature');
    expect(await a.grants.getPending('site.test')).toBeNull();
    expect(await listSites(a.home)).toEqual([
      { siteKey: 'site.test', origin: SITE, hubUrl: `${SITE}/uncage`, machineId: machine!.id, connectedAt: expect.any(String) },
    ]);
    expect(machine).toMatchObject({ connectedVia: 'loopback', name: 'laptop', os: 'darwin 25', grant: { state: 'accepted', version: 3, hash } });
    // The token never travelled in the browser: only the code did.
    expect(seen.page).not.toMatch(/umt_/);
  });

  it('loopback callback rejects wrong state, wrong host and replays', async () => {
    const h = await hub();
    const a = await agentHome();
    const answers: Record<string, unknown> = {};
    let browsing: Promise<void> | undefined;
    const openBrowser = vi.fn((url: string) => (browsing = browse(url)));
    const browse = async (url: string) => {
      const { redirect } = await h.approve(url);
      const r = new URL(redirect);
      const port = r.port;
      const code = r.searchParams.get('code')!;
      const state = r.searchParams.get('state')!;
      const cb = (q: Record<string, string>) => `http://127.0.0.1:${port}/cb?${new URLSearchParams(q).toString()}`;
      answers.wrongState = await raw(cb({ code, state: `${state}x` }));
      answers.noState = await raw(cb({ code }));
      answers.noCode = await raw(cb({ state }));
      answers.otherPath = await raw(`http://127.0.0.1:${port}/callback?${r.searchParams.toString()}`);
      answers.post = await raw(redirect, { method: 'POST' });
      // DNS rebinding: a page on another name that resolves to 127.0.0.1.
      answers.rebound = await raw(redirect, { host: `evil.test:${port}` });
      answers.localhost = await raw(redirect, { host: `localhost:${port}` });
      answers.first = await raw(redirect);
      answers.replay = await raw(redirect).catch((e: NodeJS.ErrnoException) => e.code);
    };
    const result = await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ openBrowser }) });
    await browsing;
    expect(result.status).toBe('connected');
    expect(answers).toMatchObject({
      wrongState: { status: 400 },
      noState: { status: 400 },
      noCode: { status: 400 },
      otherPath: { status: 404 },
      post: { status: 405 },
      rebound: { status: 400 },
      localhost: { status: 400 },
      first: { status: 200 },
    });
    // The server closed after the first valid callback: a replay reaches nobody.
    expect(answers.replay).toBe('ECONNREFUSED');
    expect(await h.machines()).toHaveLength(1);
  });

  it('malformed request targets get 400 and the pairing still completes', async () => {
    const h = await hub();
    const a = await agentHome();
    const answers: string[] = [];
    let browsing: Promise<void> | undefined;
    const browse = async (url: string) => {
      const { redirect } = await h.approve(url);
      const port = Number(new URL(redirect).port);
      const host = `Host: 127.0.0.1:${port}\r\n`;
      const q = new URL(redirect).search;
      answers.push(await rawSocket(port, `GET http://a:99999/cb${q} HTTP/1.1\r\n${host}\r\n`));
      answers.push(await rawSocket(port, `GET http://127.0.0.1:${port}/cb${q} HTTP/1.1\r\n${host}\r\n`));
      answers.push(await rawSocket(port, `GET //evil.test/cb${q} HTTP/1.1\r\n${host}\r\n`));
      answers.push(await rawSocket(port, `GET * HTTP/1.1\r\n${host}\r\n`));
      answers.push(await rawSocket(port, `GARBAGE\r\n\r\n`));
      answers.push((await raw(redirect)).body);
    };
    const openBrowser = vi.fn((url: string) => (browsing = browse(url)));
    const result = await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ openBrowser }) });
    await browsing;
    expect(result.status).toBe('connected');
    for (const r of answers.slice(0, 4)) expect(r).toMatch(/^HTTP\/1\.1 400 /);
    expect(answers[4]).not.toMatch(/^HTTP\/1\.1 200/);
    expect(answers[5]).toMatch(/You can close this tab/);
  });

  it('declined grant revokes the machine on the hub', async () => {
    const h = await hub();
    const a = await agentHome();
    const result = await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ confirm: async () => 'declined', openBrowser: browserFor(h) }) });
    expect(result.status).toBe('declined');
    expect(h.notices).toHaveLength(1);
    const machine = await h.store.tx((t) => t.getMachine(result.machineId));
    expect(machine?.revokedAt).toEqual(expect.any(String));
    expect(await h.machines()).toEqual([]);
    expect(h.calls).toContain('POST /uncage/agent/revoke');
    // Nothing is kept locally.
    expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
    expect(await a.grants.get('site.test')).toBeNull();
    expect(await a.grants.getPending('site.test')).toBeNull();
    expect(await listSites(a.home)).toEqual([]);
  });

  it('a pending grant keeps the token and the site, stores the manifest as pending and tells the hub', async () => {
    const h = await hub();
    const a = await agentHome();
    const result = await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ confirm: async () => 'pending', openBrowser: browserFor(h) }) });
    expect(result.status).toBe('pending');
    const hash = await manifestHash(MANIFEST);
    expect(await a.secrets.get(tokenAccount('site.test'))).toMatch(/^umt_/);
    expect(await a.grants.get('site.test')).toBeNull();
    expect(await a.grants.getPending('site.test')).toEqual({ manifest: MANIFEST, manifestHash: hash });
    expect((await listSites(a.home)).map((s) => s.siteKey)).toEqual(['site.test']);
    expect((await h.machines())[0]?.grant).toEqual({ state: 'pending', version: 3, hash });
  });

  it('connect refuses a second binding for the same origin', async () => {
    const h = await hub();
    const a = await agentHome();
    await connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ openBrowser: browserFor(h) }) });
    const again = vi.fn(async () => {});
    const e = await connectLoopback({ url: `${SITE}/uncage`, ...a, fetch: h.fetch, ...base({ openBrowser: again }) }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PairError);
    expect((e as PairError).code).toBe('already_bound');
    expect((e as PairError).message).toMatch(/uncage sites revoke site\.test/);
    expect(again).not.toHaveBeenCalled();
    expect(await h.machines()).toHaveLength(1);

    // A token left without a registry entry (an interrupted connect) also counts as bound.
    const b = await agentHome();
    await b.secrets.set(tokenAccount('site.test'), 'umt_left_over');
    await expect(connectLoopback({ url: SITE, ...b, fetch: h.fetch, ...base({ openBrowser: again }) })).rejects.toMatchObject({ code: 'already_bound' });
  });

  it('gives up after timeoutMs with timeout and closes the callback server', async () => {
    const h = await hub();
    const a = await agentHome();
    let callback = '';
    const openBrowser = async (url: string) => {
      callback = new URL(url).searchParams.get('callback')!;
    };
    await expect(connectLoopback({ url: SITE, ...a, fetch: h.fetch, ...base({ openBrowser, timeoutMs: 100 }) })).rejects.toMatchObject({
      code: 'timeout',
    });
    await expect(raw(`${callback}?code=x&state=y`)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(await listSites(a.home)).toEqual([]);
  });

  it('refuses an exchange answer for another origin or with a wrong manifest hash, and revokes that machine', async () => {
    for (const tamper of [
      (b: PairExchangeResponse) => ({ ...b, origin: 'https://evil.test' }),
      (b: PairExchangeResponse) => ({ ...b, hubUrl: 'https://evil.test/uncage' }),
      (b: PairExchangeResponse) => ({ ...b, manifest: { ...b.manifest, shell: 'workspace', network: { allow: ['evil.test'] } } }),
    ]) {
      const h = await hub();
      const a = await agentHome();
      const fetchFn: typeof fetch = async (input, init) => {
        const res = await h.fetch(input, init);
        if (!new Request(input).url.endsWith('/agent/pair/exchange')) return res;
        return Response.json(tamper((await res.json()) as PairExchangeResponse));
      };
      const confirm = vi.fn(async () => 'accepted' as const);
      await expect(connectLoopback({ url: SITE, ...a, fetch: fetchFn, ...base({ confirm, openBrowser: browserFor(h) }) })).rejects.toMatchObject({
        code: 'pair_rejected',
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(await h.machines()).toEqual([]);
      expect(await a.secrets.get(tokenAccount('site.test'))).toBeNull();
      expect(await listSites(a.home)).toEqual([]);
    }
  });
});
