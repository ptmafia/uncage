import {
  AGENT_WS_CLOSE,
  DEFAULT_MANIFEST,
  PAIR_CODE_TTL_MS,
  PROTOCOL,
  TICKET_TTL_MS,
  TICKET_WARNING,
  manifestHash,
  type CapabilityManifest,
  type Command,
  type MachineView,
  type PairExchangeResponse,
  type TicketIssueResponse,
} from '@uncage/protocol';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentChannel } from './agent-channel.js';
import { hashToken } from './auth.js';
import { memoryBus, type Bus } from './bus/index.js';
import { createHub, type Hub, type HubOptions, type MachineConnectedEvent } from './hub.js';
import { pgliteHubStore } from './node/index.js';
import type { HubStore } from './store/types.js';
import { defineTool } from './tools.js';

const T0 = Date.parse('2026-11-18T12:00:00.000Z');
let nowMs = T0;
const SITE = 'https://site.test';
const CALLBACK = 'http://127.0.0.1:53682/cb';

let store: HubStore;
let bus: Bus;
let hub: Hub;
const getUser: HubOptions['getUser'] = async (req) => {
  const id = req.headers.get('x-user');
  return id ? { id } : null;
};
const make = (over: Partial<HubOptions> = {}) =>
  createHub({ publicUrl: `${SITE}/app`, getUser, store, bus, now: () => new Date(nowMs), longPollMs: 50, pollIntervalMs: 20, ...over });

beforeEach(async () => {
  nowMs = T0;
  store = await pgliteHubStore({});
  bus = memoryBus();
  hub = make();
});
afterEach(async () => {
  await hub.close();
  await store.close();
});

const reset = async (over: Partial<HubOptions>) => {
  await hub.close();
  hub = make(over);
};

type Json = Record<string, unknown>;
const send = async (method: string, path: string, init: { user?: string; body?: unknown; headers?: Record<string, string>; token?: string } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...init.headers };
  if (init.user) headers['x-user'] = init.user;
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const url = path.startsWith('http') ? path : `${SITE}/uncage${path}`;
  const res = await hub.handle(new Request(url, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }));
  if (!res) return { status: 0, json: null as unknown as Json, res };
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json, res };
};

const b64url = (buf: Buffer) => buf.toString('base64url');
const VERIFIER = 'v'.repeat(43) + '-verifier_0123456789';
const challengeOf = (verifier: string) => b64url(createHash('sha256').update(verifier).digest());
const CHALLENGE = challengeOf(VERIFIER);

/** Approves a loopback pairing as `user` and returns the code from the redirect. */
async function approve(user = 'u1', challenge = CHALLENGE): Promise<string> {
  const r = await send('POST', '/api/pair/approve', { user, body: { challenge, callback: CALLBACK, state: 'st 1&x' } });
  expect(r.status).toBe(200);
  const redirect = new URL(r.json.redirect as string);
  expect(`${redirect.origin}${redirect.pathname}`).toBe(CALLBACK);
  expect(redirect.searchParams.get('state')).toBe('st 1&x');
  return redirect.searchParams.get('code')!;
}
const exchange = (code: string, verifier = VERIFIER) =>
  send('POST', '/agent/pair/exchange', { body: { code, verifier, name: 'laptop', os: 'darwin' } });
const issueTicket = async (user = 'u1') => {
  const r = await send('POST', '/api/pair/tickets', { user, headers: { origin: SITE } });
  expect(r.status).toBe(200);
  return r.json as unknown as TicketIssueResponse;
};
const redeem = (ticket: string) => send('POST', '/agent/pair/ticket', { body: { ticket, name: 'ci-box', os: 'linux' } });
const machines = async (user = 'u1') => (await send('GET', '/api/machines', { user })).json.machines as MachineView[];
const commandsOf = (machineId: string): Promise<Command[]> => store.tx((t) => t.readCommands(machineId, 0, 100));
const hello = (token: string, grant?: unknown) =>
  send('POST', '/agent/hello', {
    token,
    body: { protocol: PROTOCOL, agentVersion: '1.0.0', name: 'laptop', os: 'darwin', runtimes: [], ...(grant ? { grant } : {}) },
  });

describe('loopback pairing', () => {
  it('approve rejects non-loopback callbacks', async () => {
    const rejected = [
      'http://localhost:53682/cb',
      'https://127.0.0.1:53682/cb',
      'http://127.0.0.1/cb',
      'http://127.0.0.1:80/cb',
      'http://127.0.0.1:53682/other',
      'http://127.0.0.1:53682/cb?x=1',
      'http://127.0.0.1:53682/cb#f',
      'http://user@127.0.0.1:53682/cb',
      'http://127.0.0.1.evil.test:53682/cb',
      'http://[::1]:53682/cb',
      'http://evil.test/cb',
    ];
    for (const callback of rejected) {
      const r = await send('POST', '/api/pair/approve', { user: 'u1', body: { challenge: CHALLENGE, callback, state: 's' } });
      expect([callback, r.status, r.json.code]).toEqual([callback, 400, 'pair_rejected']);
      const info = await send('GET', `/api/pair?challenge=${CHALLENGE}&callback=${encodeURIComponent(callback)}&state=s`, { user: 'u1' });
      expect([callback, info.status, info.json.code]).toEqual([callback, 400, 'pair_rejected']);
    }
  });

  it('pair info shows the origin, manifest and its hash', async () => {
    const r = await send('GET', `/api/pair?challenge=${CHALLENGE}&callback=${encodeURIComponent(CALLBACK)}&state=s`, { user: 'u1' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ origin: SITE, manifest: DEFAULT_MANIFEST, manifestHash: await manifestHash(DEFAULT_MANIFEST), account: { id: 'u1' } });
    expect((await send('GET', `/api/pair?challenge=${CHALLENGE}&callback=${encodeURIComponent(CALLBACK)}&state=s`)).status).toBe(401);
  });

  it.each(['challenge', 'callback', 'state'])('rejects a repeated %s parameter in the pair link', async (name) => {
    const query = new URLSearchParams({ challenge: CHALLENGE, callback: CALLBACK, state: 's' });
    query.append(name, query.get(name)!);
    const r = await send('GET', `/api/pair?${query}`, { user: 'u1' });
    expect(r.status).toBe(400);
  });

  it('pair info shows the signed-in account label', async () => {
    await reset({ getUser: async (req) => (req.headers.get('x-user') ? { id: 'u1', label: 'ada@example.com\u202E\n' } : null) });
    const r = await send('GET', `/api/pair?challenge=${CHALLENGE}&callback=${encodeURIComponent(CALLBACK)}&state=s`, { user: 'u1' });
    expect(r.json.account).toEqual({ id: 'u1', label: 'ada@example.com' });
  });

  it('exchange rejects a malformed verifier', async () => {
    const code = await approve();
    for (const verifier of ['short', 'v'.repeat(42), 'v'.repeat(129), 'v'.repeat(42) + ' ', 'v'.repeat(42) + '+', 'v'.repeat(42) + '/']) {
      const r = await exchange(code, verifier);
      expect([r.status, r.json.code], verifier).toEqual([400, 'invalid_request']);
    }
    // A malformed verifier does not spend the code.
    expect((await exchange(code)).status).toBe(200);
    expect((await exchange(await approve('u1', challengeOf('a.b~c-' + 'x'.repeat(37))), 'a.b~c-' + 'x'.repeat(37))).status).toBe(200);
  });

  it('machine name with control and bidi chars is sanitized before onMachineConnected', async () => {
    const seen: MachineConnectedEvent[] = [];
    await reset({ onMachineConnected: async (e) => void seen.push(e) });
    const { ticket } = await issueTicket();
    const r = await send('POST', '/agent/pair/ticket', { body: { ticket, name: 'evil\u202Egnp.exe\r\n\u0007box' + 'x'.repeat(300), os: 'li\u2067nux\u0000' } });
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const name = 'evilgnp.exebox' + 'x'.repeat(114);
    expect(seen[0]!.machine).toMatchObject({ name, os: 'linux' });
    expect(name).toHaveLength(128);
    const [view] = await machines();
    expect(view).toMatchObject({ name, os: 'linux' });
    // hello sanitizes the same way.
    const out = r.json as unknown as PairExchangeResponse;
    await send('POST', '/agent/hello', {
      token: out.token,
      body: { protocol: PROTOCOL, agentVersion: '1.0.0', name: 'new\u200Fname\t', os: 'mac\u001bos', runtimes: [] },
    });
    expect((await machines())[0]).toMatchObject({ name: 'newname', os: 'macos' });
  });

  it('approve requires a signed-in user and same-origin POST', async () => {
    const body = { challenge: CHALLENGE, callback: CALLBACK, state: 's' };
    expect((await send('POST', '/api/pair/approve', { body })).status).toBe(401);
    const cross = await send('POST', '/api/pair/approve', { user: 'u1', body, headers: { origin: 'https://evil.test' } });
    expect([cross.status, cross.json.code]).toEqual([403, 'unauthorized']);
    const form = await send('POST', '/api/pair/approve', { user: 'u1', body, headers: { 'content-type': 'text/plain' } });
    expect(form.status).toBe(415);
    for (const path of ['/api/pair/tickets', '/api/machines/m1/revoke']) {
      expect((await send('POST', path, { user: 'u1', headers: { origin: 'https://evil.test' } })).status).toBe(403);
      expect((await send('POST', path, { headers: { origin: SITE } })).status).toBe(401);
    }
    // Nothing was issued by the refused requests.
    expect(await machines()).toEqual([]);
  });

  it('approve refuses a malformed challenge or an oversized state', async () => {
    for (const body of [
      { challenge: 'short', callback: CALLBACK, state: 's' },
      { challenge: CHALLENGE + '=', callback: CALLBACK, state: 's' },
      { challenge: CHALLENGE, callback: CALLBACK, state: 'x'.repeat(513) },
    ]) {
      const r = await send('POST', '/api/pair/approve', { user: 'u1', body });
      expect(r.status).toBe(400);
    }
  });

  it('exchange creates the machine for the approving user and returns its token, hub URL and manifest', async () => {
    await reset({ clientIp: () => '198.51.100.7' });
    const code = await approve('u1');
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const r = await exchange(code);
    expect(r.status).toBe(200);
    const out = r.json as unknown as PairExchangeResponse;
    expect(out).toEqual({
      machineId: expect.any(String),
      token: expect.any(String),
      origin: SITE,
      hubUrl: `${SITE}/uncage`,
      manifest: DEFAULT_MANIFEST,
      manifestHash: await manifestHash(DEFAULT_MANIFEST),
    });
    const m = await store.tx((t) => t.getMachine(out.machineId));
    expect(m).toMatchObject({ userId: 'u1', name: 'laptop', os: 'darwin', connectedVia: 'loopback', connectIp: '198.51.100.7', grantState: 'none' });
    expect(m!.tokenHash).toBe(await hashToken(out.token));
    // The code itself is never stored.
    expect(await store.tx((t) => t.takePairCode(code, new Date(nowMs).toISOString()))).toBeNull();
    expect((await hello(out.token)).status).toBe(200);
  });

  it('exchange requires the PKCE verifier', async () => {
    const code = await approve();
    const wrong = await exchange(code, 'w'.repeat(43));
    expect([wrong.status, wrong.json.code]).toEqual([400, 'pair_code_invalid']);
    // The failed attempt spent the code: the right verifier no longer works.
    const right = await exchange(code);
    expect([right.status, right.json.code]).toEqual([400, 'pair_code_invalid']);
    expect(await machines()).toEqual([]);
  });

  it('pairing code is single use', async () => {
    const code = await approve();
    expect((await exchange(code)).status).toBe(200);
    const again = await exchange(code);
    expect([again.status, again.json.code]).toEqual([400, 'pair_code_invalid']);
    const [a, b] = await Promise.all([exchange(await approve()), exchange('nope')]);
    expect([a.status, b.status]).toEqual([200, 400]);
    expect(await machines()).toHaveLength(2);
  });

  it('pairing code expires after PAIR_CODE_TTL_MS', async () => {
    const fresh = await approve();
    const stale = await approve();
    nowMs = T0 + PAIR_CODE_TTL_MS - 1;
    expect((await exchange(fresh)).status).toBe(200);
    nowMs = T0 + PAIR_CODE_TTL_MS;
    const r = await exchange(stale);
    expect([r.status, r.json.code]).toEqual([400, 'pair_code_invalid']);
  });

  it('loopback exchange also notifies', async () => {
    const seen: MachineConnectedEvent[] = [];
    await reset({ onMachineConnected: (e) => void seen.push(e) });
    const out = (await exchange(await approve())).json as unknown as PairExchangeResponse;
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ userId: 'u1', via: 'loopback', machine: { id: out.machineId, ip: null } });
  });
});

describe('headless tickets', () => {
  it('issue response carries the warning copy', async () => {
    const t = await issueTicket();
    expect(t.ticket).toMatch(/^uct_[A-Za-z0-9_-]{43}$/);
    expect(t.warning).toBe(TICKET_WARNING);
    expect(t.warning).toBe('Do not send this command to anyone, including support.');
    expect(t.command).toBe(`uncage connect ${SITE} --ticket ${t.ticket}`);
    expect(t.issuedAt).toBe(new Date(T0).toISOString());
    expect(t.expiresAt).toBe(new Date(T0 + TICKET_TTL_MS).toISOString());
  });

  it('ticket is single use', async () => {
    const { ticket } = await issueTicket();
    expect((await redeem(ticket)).status).toBe(200);
    const again = await redeem(ticket);
    expect([again.status, again.json.code]).toEqual([400, 'ticket_used']);
    const unknown = await redeem('uct_' + 'A'.repeat(43));
    expect([unknown.status, unknown.json.code]).toEqual([400, 'pair_code_invalid']);
  });

  it('expired ticket is refused', async () => {
    const { ticket } = await issueTicket();
    nowMs = T0 + TICKET_TTL_MS;
    const r = await redeem(ticket);
    expect([r.status, r.json.code]).toEqual([400, 'ticket_expired']);
    expect(await machines()).toEqual([]);
  });

  it('ticket is bound to the issuing account', async () => {
    const { ticket } = await issueTicket('u2');
    const out = (await redeem(ticket)).json as unknown as PairExchangeResponse;
    expect((await store.tx((t) => t.getMachine(out.machineId)))!.userId).toBe('u2');
    expect(await machines('u1')).toEqual([]);
    expect((await machines('u2')).map((m) => m.id)).toEqual([out.machineId]);
  });

  it('ticket exchange notifies with name, os, ip and a disconnect link', async () => {
    const seen: MachineConnectedEvent[] = [];
    await reset({ clientIp: () => '203.0.113.9', onMachineConnected: async (e) => void seen.push(e) });
    const { ticket } = await issueTicket();
    const out = (await redeem(ticket)).json as unknown as PairExchangeResponse;
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({
      userId: 'u1',
      machine: { id: out.machineId, name: 'ci-box', os: 'linux', ip: '203.0.113.9' },
      via: 'ticket',
      at: new Date(T0).toISOString(),
      disconnectUrl: `${SITE}/uncage/machines/${encodeURIComponent(out.machineId)}/disconnect`,
    });
    const [view] = await machines();
    expect(view).toMatchObject({ id: out.machineId, name: 'ci-box', os: 'linux', ip: '203.0.113.9', connectedVia: 'ticket' });
  });

  it('a machine just paired is not online until its agent calls the hub (hello, commands or reports)', async () => {
    const at = new Date(T0).toISOString();
    // Ticket pairing: offline, awaiting its agent, lastSeenAt is the pairing time on the wire.
    const out = (await redeem((await issueTicket()).ticket)).json as unknown as PairExchangeResponse;
    expect((await machines())[0]).toMatchObject({ online: false, awaitingAgent: true, lastSeenAt: at, createdAt: at });
    // Loopback pairing too.
    const lb = (await exchange(await approve())).json as unknown as PairExchangeResponse;
    expect((await machines()).find((m) => m.id === lb.machineId)).toMatchObject({ online: false, awaitingAgent: true });
    // The first agent call marks it seen even inside the presence batching interval (here 5 s).
    nowMs = T0 + 5_000;
    expect((await hello(out.token)).status).toBe(200);
    const seen = (await machines()).find((m) => m.id === out.machineId)!;
    expect(seen).toMatchObject({ online: true, lastSeenAt: new Date(T0 + 5_000).toISOString() });
    expect(seen.awaitingAgent).toBeUndefined();
    // Any agent call counts, not just hello: a commands poll.
    expect((await send('GET', '/agent/commands?after=0', { token: lb.token })).status).toBe(200);
    expect((await machines()).find((m) => m.id === lb.machineId)).toMatchObject({ online: true });
    // And it goes offline again after the online window.
    nowMs = T0 + 5_000 + 61_000;
    expect((await machines()).find((m) => m.id === out.machineId)).toMatchObject({ online: false });
  });

  it('a custom disconnectUrl and pairPageUrl are used; a failing notifier does not fail the exchange', async () => {
    const warn = vi.fn();
    await reset({
      pairPageUrl: 'https://app.site.test/connect',
      disconnectUrl: (id) => `https://app.site.test/devices/${id}`,
      onMachineConnected: () => {
        throw new Error('mail down');
      },
      logger: { warn },
    });
    const { ticket } = await issueTicket();
    const r = await redeem(ticket);
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('uncage hub: onMachineConnected failed', expect.anything()));
    expect((await send('GET', '/.well-known/uncage')).json).toEqual({ hub: `${SITE}/uncage`, pairPage: 'https://app.site.test/connect' });
  });

  it('exchanges are rate limited per client IP only when clientIp knows it', async () => {
    let ip: string | null = '192.0.2.1';
    await reset({ clientIp: () => ip });
    for (let i = 0; i < 10; i++) expect((await redeem('uct_x')).status).toBe(400);
    const limited = await exchange('nope');
    expect([limited.status, limited.json.code]).toEqual([429, 'rate_limited']);
    expect(limited.res!.headers.get('retry-after')).toMatch(/^\d+$/);
    ip = '192.0.2.2';
    expect((await redeem('uct_x')).status).toBe(400);
    nowMs = T0 + 60_000;
    ip = '192.0.2.1';
    expect((await redeem('uct_x')).status).toBe(400);
    // Without an IP there is no shared bucket to exhaust.
    ip = null;
    for (let i = 0; i < 15; i++) expect((await redeem('uct_x')).status).toBe(400);
  });
});

describe('manifest delivery and grant state', () => {
  const manifest: CapabilityManifest = {
    version: 3,
    files: 'workspace',
    network: { allow: ['api.example.com'] },
    shell: 'workspace',
    tools: ['echo'],
    skills: [],
    maxPermission: 'grant',
  };
  const paired = async () => (await redeem((await issueTicket()).ticket)).json as unknown as PairExchangeResponse;

  it('default manifest offers the hub tools by name', async () => {
    await reset({ tools: [defineTool({ name: 'echo', description: 'Echo', input: z.object({}), handler: async () => ({}) })] });
    const out = await paired();
    expect(out.manifest).toEqual({ ...DEFAULT_MANIFEST, tools: ['echo'] });
  });

  it('createHub refuses an invalid capabilities manifest', () => {
    expect(() => make({ capabilities: { ...manifest, network: { allow: ['Bad Host'] } } })).toThrow(/capabilities/);
  });

  it('hello returns manifest version and hash', async () => {
    await reset({ capabilities: manifest });
    const out = await paired();
    const r = await hello(out.token);
    expect(r.json.manifest).toEqual({ version: 3, hash: await manifestHash(manifest) });
    const m = await send('GET', '/agent/manifest', { token: out.token });
    expect(m.json).toEqual({ manifest, manifestHash: await manifestHash(manifest) });
    expect((await send('GET', '/agent/manifest')).status).toBe(401);
  });

  it('agent grant status shows in /api/machines', async () => {
    await reset({ capabilities: manifest });
    const out = await paired();
    expect((await machines())[0]!.grant).toEqual({ state: 'none', version: null, hash: null });
    const hash = await manifestHash(manifest);
    const r = await send('POST', '/agent/grant', { token: out.token, body: { state: 'accepted', version: 3, hash } });
    expect(r.status).toBe(204);
    expect((await machines())[0]!.grant).toEqual({ state: 'accepted', version: 3, hash });
    await hello(out.token, { state: 'pending', version: 3, hash });
    expect((await machines())[0]!.grant).toEqual({ state: 'pending', version: 3, hash });
    expect((await send('POST', '/agent/grant', { token: out.token, body: { state: 'bogus' } })).status).toBe(400);
  });

  it('a grant the hub cannot read is ignored, never a rejected hello (I5, ledger "Ruling (final B5)")', async () => {
    await reset({ capabilities: manifest });
    const out = await paired();
    const hash = await manifestHash(manifest);
    expect((await send('POST', '/agent/grant', { token: out.token, body: { state: 'accepted', version: 3, hash } })).status).toBe(204);
    for (const grant of [{ state: 'declined', version: 3, hash }, { state: 'accepted', version: 3, hash: `sha256:${'a'.repeat(200)}` }, { state: 'accepted', version: 'three', hash }]) {
      const r = await hello(out.token, grant);
      expect(r.status, JSON.stringify(grant)).toBe(200);
    }
    expect((await send('POST', '/agent/grant', { token: out.token, body: { state: 'declined', version: 3, hash } })).status).toBe(204);
    expect((await machines())[0]!.grant).toEqual({ state: 'accepted', version: 3, hash });
    expect(await commandsOf(out.machineId)).toEqual([]);
  });

  it('a reported grant hash that differs from the manifest enqueues grantUpdate once per reported/served pair', async () => {
    await reset({ capabilities: manifest });
    const out = await paired();
    const hash = await manifestHash(manifest);
    await hello(out.token, { state: 'accepted', version: 2, hash: 'sha256:old' });
    await send('POST', '/agent/grant', { token: out.token, body: { state: 'accepted', version: 2, hash: 'sha256:old' } });
    await hello(out.token, { state: 'accepted', version: 2, hash: 'sha256:old' });
    expect((await commandsOf(out.machineId)).map((c) => [c.id, c.op, c.args])).toEqual([[`grant:sha256:old:${hash}`, 'grantUpdate', { version: 3, hash }]]);
    // Matching hash: nothing more. A hello without grant (older agent): nothing.
    await hello(out.token, { state: 'accepted', version: 3, hash });
    await hello(out.token);
    expect(await commandsOf(out.machineId)).toHaveLength(1);
    // The site upgrades its manifest: a new hash is a new command.
    const v4 = { ...manifest, version: 4, tools: ['echo', 'buy'] };
    await reset({ capabilities: v4 });
    await hello(out.token, { state: 'accepted', version: 3, hash });
    const cmds = await commandsOf(out.machineId);
    expect(cmds.map((c) => c.id)).toEqual([`grant:sha256:old:${hash}`, `grant:${hash}:${await manifestHash(v4)}`]);
  });

  it('grantUpdate re-issued on an A→B→A→B flip', async () => {
    const a = manifest;
    const b = { ...manifest, version: 4 };
    const [ha, hb] = [await manifestHash(a), await manifestHash(b)];
    await reset({ capabilities: a });
    const out = await paired();
    const accepted = (version: number, hash: string) => ({ state: 'accepted', version, hash });
    // Served A, agent holds nothing yet: update to A.
    await hello(out.token, { state: 'none', version: null, hash: null });
    await hello(out.token, accepted(3, ha));
    // Rolling deploys: the served manifest flips B, A, B; the agent follows each time.
    for (const [served, held] of [[b, accepted(3, ha)], [a, accepted(4, hb)], [b, accepted(3, ha)]] as const) {
      await reset({ capabilities: served });
      await hello(out.token, held);
      // A repeated report of the same holding is not re-issued.
      await send('POST', '/agent/grant', { token: out.token, body: held });
      await hello(out.token, held);
    }
    const cmds = (await commandsOf(out.machineId)).filter((c) => c.op === 'grantUpdate');
    expect(cmds.map((c) => (c.args as { hash: string }).hash)).toEqual([ha, hb, ha, hb]);
    expect(new Set(cmds.map((c) => c.id)).size).toBe(4);
    expect(cmds[0]!.id).toBe(`grant:none:${ha}`);
    expect(cmds[1]!.id).toBe(`grant:${ha}:${hb}`);
  });

  it('grantUpdate wakes a waiting long-poll', async () => {
    await reset({ capabilities: manifest, longPollMs: 5_000 });
    const out = await paired();
    const poll = send('GET', '/agent/commands?after=0', { token: out.token });
    await new Promise((r) => setTimeout(r, 30));
    await send('POST', '/agent/grant', { token: out.token, body: { state: 'none', version: null, hash: null } });
    const r = await poll;
    expect((r.json.commands as Command[]).map((c) => c.op)).toEqual(['grantUpdate']);
  });

  it('default run permission is capped by maxPermission; an explicit one above it is policy_denied', async () => {
    const out = await paired();
    await store.tx((t) =>
      t.insertSession({ id: 's1', userId: 'u1', machineId: out.machineId, runtime: 'claude', status: 'ready', settings: {}, lastSeq: 0, createdAt: new Date(T0).toISOString() }),
    );
    const denied = await send('POST', '/api/sessions/s1/runs', { user: 'u1', body: { prompt: 'hi', permission: 'write', idempotencyKey: 'k0' } });
    expect([denied.status, denied.json.code]).toEqual([403, 'policy_denied']);
    expect((await send('POST', '/api/sessions/s1/runs', { user: 'u1', body: { prompt: 'hi', idempotencyKey: 'k1' } })).status).toBe(202);
    const start = (await commandsOf(out.machineId)).find((c) => c.op === 'startRun')!;
    expect((start.args as { permission: string }).permission).toBe('read');
  });
});

describe('revoke', () => {
  const paired = async () => (await redeem((await issueTicket()).ticket)).json as unknown as PairExchangeResponse;

  it('browser revoke sets revokedAt and next agent call is 401 / WS closes 4401', async () => {
    const out = await paired();
    const ws = await hub.agentChannel(new Request(`${SITE}/uncage/agent/ws`, { headers: { authorization: `Bearer ${out.token}` } }));
    expect(ws).not.toBeInstanceOf(Response);
    const ch = ws as AgentChannel;
    const frame = (f: Json) => ch.receive(JSON.stringify({ v: PROTOCOL.max, ...f })).then((s) => JSON.parse(s!) as Json);
    expect((await frame({ t: 'hello', id: 'h', protocol: PROTOCOL, agentVersion: '1', name: 'n', os: 'o', runtimes: [] })).t).toBe('welcome');
    // Someone else cannot revoke it.
    expect((await send('POST', `/api/machines/${out.machineId}/revoke`, { user: 'u2', headers: { origin: SITE } })).status).toBe(404);

    nowMs = T0 + 5_000;
    const r = await send('POST', `/api/machines/${out.machineId}/revoke`, { user: 'u1', headers: { origin: SITE } });
    expect(r.status).toBe(204);
    expect((await store.tx((t) => t.getMachine(out.machineId)))!.revokedAt).toBe(new Date(T0 + 5_000).toISOString());
    expect(await machines()).toEqual([]);
    // The agent learns of it from a revoke command, then every call is refused as machine_revoked.
    expect((await commandsOf(out.machineId)).map((c) => c.op)).toContain('revoke');
    const http = await send('GET', '/agent/commands?after=0', { token: out.token });
    expect([http.status, http.json.code]).toEqual([401, 'machine_revoked']);
    expect(await frame({ t: 'pull', id: 'p', after: 0 })).toMatchObject({ t: 'error', status: 401, error: { code: 'machine_revoked' } });
    expect(await ch.closed).toMatchObject({ code: AGENT_WS_CLOSE.revoked });
    const reopen = await hub.agentChannel(new Request(`${SITE}/uncage/agent/ws`, { headers: { authorization: `Bearer ${out.token}` } }));
    expect(reopen).toBeInstanceOf(Response);
    expect(((await (reopen as Response).json()) as Json).code).toBe('machine_revoked');
    // Revoking again is idempotent; an unknown machine is 404.
    expect((await send('POST', `/api/machines/${out.machineId}/revoke`, { user: 'u1', headers: { origin: SITE } })).status).toBe(204);
    expect((await send('POST', '/api/machines/nope/revoke', { user: 'u1', headers: { origin: SITE } })).status).toBe(404);
  });

  it('agent self-revoke', async () => {
    const out = await paired();
    const r = await send('POST', '/agent/revoke', { token: out.token });
    expect(r.status).toBe(204);
    expect((await store.tx((t) => t.getMachine(out.machineId)))!.revokedAt).toBe(new Date(T0).toISOString());
    expect(await machines()).toEqual([]);
    const after = await send('POST', '/agent/revoke', { token: out.token });
    expect([after.status, after.json.code]).toEqual([401, 'machine_revoked']);
    const bogus = await send('POST', '/agent/revoke', { token: 'nope' });
    expect([bogus.status, bogus.json.code]).toEqual([401, 'unauthorized']);
  });
});

describe('discovery and site pages', () => {
  it('well-known discovery', async () => {
    const expected = { hub: `${SITE}/uncage`, pairPage: `${SITE}/uncage/pair` };
    expect((await send('GET', `${SITE}/.well-known/uncage`)).json).toEqual(expected);
    expect((await send('GET', '/.well-known/uncage')).json).toEqual(expected);
    expect((await send('POST', `${SITE}/.well-known/uncage`)).status).toBe(0);
    await reset({ basePath: '/api/uncage' });
    expect((await send('GET', `${SITE}/.well-known/uncage`)).json).toEqual({ hub: `${SITE}/api/uncage`, pairPage: `${SITE}/api/uncage/pair` });
  });

  it('the default pair page and disconnect page paths are left to the site', async () => {
    expect((await send('GET', '/pair?challenge=x')).status).toBe(0);
    expect((await send('GET', '/machines/m_1/disconnect')).status).toBe(0);
    expect((await send('POST', '/machines/m_1/disconnect')).status).toBe(0);
    expect((await send('GET', '/nope')).status).toBe(404);
  });
});
