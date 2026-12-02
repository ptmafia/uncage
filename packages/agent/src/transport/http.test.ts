import { PROTOCOL, type AgentHelloRequest } from '@uncage/protocol';
import { describe, expect, it } from 'vitest';
import { httpTransport, TransportError, defaultWsUrl } from './index.js';

const HUB = 'https://site.test/uncage';
const hello: AgentHelloRequest = { protocol: PROTOCOL, agentVersion: '1.0.0', name: 'box', os: 'linux', runtimes: [] };

type Seen = { url: string; method: string; auth: string | null; body: string | null };

/** A `fetch` answering every request with `respond(seen)`. */
function canned(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const s: Seen = {
      url: req.url,
      method: req.method,
      auth: req.headers.get('authorization'),
      body: req.method === 'GET' ? null : await req.text(),
    };
    seen.push(s);
    return respond(s);
  };
  return { fetch, seen };
}

const json = (status: number, body: unknown) => Response.json(body, { status });

async function failure(p: Promise<unknown>): Promise<TransportError> {
  const e = await p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(TransportError);
  return e as TransportError;
}

describe('httpTransport', () => {
  it('sends hello, pull and post to the agent routes with the bearer token', async () => {
    const { fetch, seen } = canned((s) => {
      if (s.url.endsWith('/agent/hello')) return json(200, { protocol: [1, 0], reportCursor: 3, commandCursorHint: 7 });
      if (s.url.includes('/agent/commands')) return json(200, { commands: [{ seq: 8, id: 'c8', op: 'x', args: {}, at: 'a' }] });
      return json(200, { cursor: 4, skipped: 0 });
    });
    const t = httpTransport({ hubUrl: `${HUB}/`, token: 'tok', fetch });
    expect(t.kind).toBe('http');
    expect(await t.hello(hello)).toEqual({ protocol: [1, 0], reportCursor: 3, commandCursorHint: 7 });
    expect(await t.pull(7, new AbortController().signal)).toEqual([{ seq: 8, id: 'c8', op: 'x', args: {}, at: 'a' }]);
    const report = { seq: 4, at: 'a', kind: 'commandResult' as const, commandId: 'c8', ok: true };
    expect(await t.post(3, [report])).toEqual({ cursor: 4, skipped: 0 });
    expect(seen.map((s) => [s.method, s.url, s.auth])).toEqual([
      ['POST', `${HUB}/agent/hello`, 'Bearer tok'],
      ['GET', `${HUB}/agent/commands?after=7`, 'Bearer tok'],
      ['POST', `${HUB}/agent/reports`, 'Bearer tok'],
    ]);
    expect(JSON.parse(seen[0]!.body!)).toEqual(hello);
    expect(JSON.parse(seen[2]!.body!)).toEqual({ from: 3, reports: [report] });
    await t.close();
  });

  it('resolves a token function on every request', async () => {
    let n = 0;
    const { fetch, seen } = canned(() => json(200, { protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 }));
    const t = httpTransport({ hubUrl: HUB, token: async () => `tok${++n}`, fetch });
    await t.hello(hello);
    await t.hello(hello);
    expect(seen.map((s) => s.auth)).toEqual(['Bearer tok1', 'Bearer tok2']);
  });

  it('maps a hub 401 to unauthorized and a proxy 401 (HTML) to unavailable', async () => {
    const hub = httpTransport({
      hubUrl: HUB,
      token: 't',
      fetch: canned(() => json(401, { code: 'unauthorized', message: 'Missing or invalid machine token' })).fetch,
    });
    const e1 = await failure(hub.hello(hello));
    expect(e1.kind).toBe('unauthorized');
    expect(e1.status).toBe(401);
    expect(e1.body?.code).toBe('unauthorized');

    // A revoked machine (ledger X10): still `unauthorized`; the body code tells it apart.
    const revoked = httpTransport({
      hubUrl: HUB,
      token: 't',
      fetch: canned(() => json(401, { code: 'machine_revoked', message: 'This computer was disconnected from the site' })).fetch,
    });
    const e3 = await failure(revoked.hello(hello));
    expect(e3.kind).toBe('unauthorized');
    expect(e3.body?.code).toBe('machine_revoked');

    const proxy = httpTransport({
      hubUrl: HUB,
      token: 't',
      fetch: canned(() => new Response('<html><body>Sign in</body></html>', { status: 401, headers: { 'content-type': 'text/html' } })).fetch,
    });
    const e2 = await failure(proxy.hello(hello));
    expect(e2.kind).toBe('unavailable');
    expect(e2.status).toBe(401);
    expect(e2.body).toBeUndefined();
  });

  it('maps 409 incompatible, 409 gap, 408/429, other 4xx and 5xx', async () => {
    const cases: Array<[Response, TransportError['kind'], number | undefined]> = [
      [json(409, { code: 'incompatible_protocol', message: 'no', details: { hub: PROTOCOL, agent: PROTOCOL } }), 'incompatible', undefined],
      [json(409, { code: 'invalid_request', message: 'gap', details: { cursor: 5 } }), 'gap', 5],
      [json(409, { code: 'session_busy', message: 'busy' }), 'rejected', undefined],
      [json(400, { code: 'invalid_request', message: 'bad' }), 'rejected', undefined],
      [json(413, { code: 'invalid_request', message: 'big' }), 'rejected', undefined],
      [new Response('Not Found', { status: 404 }), 'rejected', undefined],
      [new Response('Request Timeout', { status: 408 }), 'unavailable', undefined],
      [json(429, { code: 'rate_limited', message: 'slow down' }), 'unavailable', undefined],
      [json(500, { code: 'internal', message: 'boom' }), 'unavailable', undefined],
      [new Response('Bad gateway', { status: 502 }), 'unavailable', undefined],
    ];
    for (const [res, kind, cursor] of cases) {
      const t = httpTransport({ hubUrl: HUB, token: 't', fetch: canned(() => res.clone()).fetch });
      const e = await failure(t.post(0, []));
      expect([res.status, e.kind, e.cursor]).toEqual([res.status, kind, cursor]);
      expect(e.status).toBe(res.status);
    }
  });

  it('a malformed 200 body is unavailable', async () => {
    const t = httpTransport({ hubUrl: HUB, token: 't', fetch: canned(() => new Response('<html/>', { status: 200 })).fetch });
    expect((await failure(t.hello(hello))).kind).toBe('unavailable');
  });

  it('network errors and timeouts are unavailable', async () => {
    const down = httpTransport({
      hubUrl: HUB,
      token: 't',
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect((await failure(down.hello(hello))).kind).toBe('unavailable');

    const hang: typeof fetch = (_input, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    const slow = httpTransport({ hubUrl: HUB, token: 't', fetch: hang, requestTimeoutMs: 20, pullTimeoutMs: 30 });
    expect((await failure(slow.post(0, []))).kind).toBe('unavailable');
    expect((await failure(slow.pull(0, new AbortController().signal))).kind).toBe('unavailable');
  });

  it('an aborted pull rejects with the AbortError, not a TransportError', async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new TypeError('aborted'))));
    const t = httpTransport({ hubUrl: HUB, token: 't', fetch: hang });
    const ac = new AbortController();
    const p = t.pull(0, ac.signal);
    ac.abort();
    const e = await p.catch((err: unknown) => err);
    expect(e).not.toBeInstanceOf(TransportError);
    expect((e as Error).name).toBe('AbortError');
    const pre = new AbortController();
    pre.abort();
    expect(((await t.pull(0, pre.signal).catch((err: unknown) => err)) as Error).name).toBe('AbortError');
  });

  it('close() rejects calls in flight with unavailable', async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new TypeError('aborted'))));
    const t = httpTransport({ hubUrl: HUB, token: 't', fetch: hang });
    const early = t.pull(0, new AbortController().signal);
    await t.close();
    expect((await failure(early)).kind).toBe('unavailable');
    const inFlight = t.pull(0, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    await t.close();
    expect((await failure(inFlight)).kind).toBe('unavailable');
  });
});

describe('defaultWsUrl', () => {
  it('swaps the scheme and appends /agent/ws', () => {
    expect(defaultWsUrl('http://127.0.0.1:8080/uncage')).toBe('ws://127.0.0.1:8080/uncage/agent/ws');
    expect(defaultWsUrl('https://site.test/uncage/')).toBe('wss://site.test/uncage/agent/ws');
    expect(defaultWsUrl('https://site.test')).toBe('wss://site.test/agent/ws');
  });
});
