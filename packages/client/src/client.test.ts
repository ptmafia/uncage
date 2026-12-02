import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUncageClient, UncageClientError, type ConnectionState, type HubEvent } from './index.js';
import { ev, fakeFetch, frame, isSse, json, pushStream, sseResponse } from './test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BASE = 'https://site.test/uncage';
const session = { id: 'ses_1', userId: 'u1', machineId: 'm1', runtime: 'fake', status: 'ready', settings: {}, lastSeq: 1, createdAt: 'x' };
const run = { id: 'run_1', sessionId: 'ses_1', state: 'queued', createdAt: 'x' };
const file = { id: 'file_1', sessionId: 'ses_1', name: 'a b.txt', mediaType: 'text/plain', bytes: 2, sha256: 'a'.repeat(64), state: 'ready', origin: 'upload', createdAt: 'x' };

/** Lets pending promise chains run (fake-timer friendly). */
const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

function collect() {
  const events: HubEvent[] = [];
  const states: ConnectionState[] = [];
  const errors: UncageClientError[] = [];
  return {
    events,
    states,
    errors,
    h: { onEvent: (e: HubEvent) => void events.push(e), onState: (s: ConnectionState) => void states.push(s), onError: (e: UncageClientError) => void errors.push(e) },
  };
}

describe('REST (wire shape)', () => {
  it.each(['fetch', 'body', 'headers'])('times out a hung REST %s even when it ignores abort', async (phase) => {
    vi.useFakeTimers();
    const f = fakeFetch(() => phase === 'fetch'
      ? new Promise<Response>(() => {})
      : new Response(new ReadableStream<Uint8Array>()));
    const client = createUncageClient({
      baseUrl: BASE,
      fetch: f.fetch,
      requestTimeoutMs: 100,
      ...(phase === 'headers' ? { headers: () => new Promise<Record<string, string>>(() => {}) } : {}),
    });
    let error: unknown;
    void client.machines().catch((e: unknown) => { error = e; });
    await vi.advanceTimersByTimeAsync(99);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(error).toBeInstanceOf(UncageClientError);
    expect(error).toMatchObject({ code: 'timeout', terminal: false });
    if (phase !== 'headers') expect(f.calls[0]?.signal?.aborted).toBe(true);
  });

  it.each([false, true])('REST caller abort wins the deadline race (fallback: %s)', async (fallback) => {
    vi.useFakeTimers();
    if (fallback) {
      class LegacyAbortSignal extends AbortSignal {}
      Object.defineProperty(LegacyAbortSignal, 'any', { value: undefined });
      vi.stubGlobal('AbortSignal', LegacyAbortSignal);
    }
    const controller = new AbortController();
    const f = fakeFetch(() => new Promise<Response>(() => {}));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch, requestTimeoutMs: 100 });
    let error: unknown;
    void client.machines({ signal: controller.signal }).catch((e: unknown) => { error = e; });
    await vi.advanceTimersByTimeAsync(50);
    const reason = new Error('User cancelled');
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(100);
    expect(error).toBe(reason);
    expect(f.calls[0]?.signal?.aborted).toBe(true);
  });

  it('allows a REST deadline of zero', async () => {
    vi.useFakeTimers();
    const f = fakeFetch(() => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ machines: [] })), 31_000)));
    const result = createUncageClient({ baseUrl: BASE, fetch: f.fetch, requestTimeoutMs: 0 }).machines();
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(result).resolves.toEqual([]);
  });

  it.each([
    { kind: 'REST', deadline: 30_000, call: (client: ReturnType<typeof createUncageClient>) => client.machines() },
    { kind: 'upload', deadline: 120_000, call: (client: ReturnType<typeof createUncageClient>) => client.uploadFile('ses_1', new File(['hi'], 'a.txt')) },
  ])('applies the default $kind deadline', async ({ deadline, call }) => {
    vi.useFakeTimers();
    const fetch = fakeFetch(() => new Promise<Response>(() => {})).fetch;
    const client = createUncageClient({ baseUrl: BASE, fetch });
    let error: unknown;
    void call(client).catch((e: unknown) => { error = e; });
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(error).toMatchObject({ code: 'timeout', terminal: false });
  });

  it('uploads use their own deadline', async () => {
    vi.useFakeTimers();
    const f = fakeFetch((_call, index) => index === 0
      ? new Promise<Response>((resolve) => setTimeout(() => resolve(json({ file }, 201)), 50))
      : new Promise<Response>(() => {}));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch, requestTimeoutMs: 10, uploadTimeoutMs: 100 });
    const blob = new File(['hi'], 'a b.txt');
    const result = client.uploadFile('ses_1', blob);
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toEqual(file);
    let error: unknown;
    void client.uploadFile('ses_1', blob).catch((e: unknown) => { error = e; });
    await vi.advanceTimersByTimeAsync(100);
    expect(error).toMatchObject({ code: 'timeout', terminal: false });
  });

  it('every method hits its 1.0 route', async () => {
    const answers: Record<string, unknown> = {
      'GET /uncage/api/machines': { machines: [{ id: 'm1' }] },
      'POST /uncage/api/machines/m%201/revoke': null,
      'GET /uncage/api/sessions': { sessions: [session] },
      'POST /uncage/api/sessions': { session },
      'POST /uncage/api/sessions/ses_1/settings': { session },
      'POST /uncage/api/sessions/ses_1/runs': { run },
      'POST /uncage/api/runs/run_1/cancel': { run: { ...run, state: 'cancelled' } },
      'POST /uncage/api/approvals/apr_1/decision': { approval: { id: 'apr_1' } },
      'POST /uncage/api/sessions/ses_1/files': { file },
      'GET /uncage/api/pair': { origin: 'https://site.test', manifest: {}, manifestHash: 'h', account: { id: 'u1' } },
      'POST /uncage/api/pair/approve': { redirect: 'http://127.0.0.1:9/cb?code=c&state=s' },
      'POST /uncage/api/pair/tickets': { ticket: 't', expiresAt: 'x', command: 'uncage connect', warning: 'w' },
      'GET /uncage/api/site': { origin: 'https://site.test', manifest: {}, manifestHash: 'h' },
    };
    const f = fakeFetch((c) => {
      const key = `${c.method} ${c.url.pathname}`;
      if (!(key in answers)) return json({ code: 'not_found', message: key }, 404);
      return answers[key] === null ? new Response(null, { status: 204 }) : json(answers[key]);
    });
    const client = createUncageClient({ baseUrl: `${BASE}/`, fetch: f.fetch, credentials: 'include', headers: () => ({ authorization: 'Bearer x' }) });

    expect(await client.machines()).toEqual([{ id: 'm1' }]);
    await client.revokeMachine('m 1');
    expect(await client.listSessions()).toEqual([session]);
    expect(await client.createSession({ machineId: 'm1', runtime: 'fake', title: 'T' })).toEqual(session);
    expect(await client.updateSettings('ses_1', { model: 'opus', effort: null })).toEqual(session);
    expect(await client.startRun('ses_1', { prompt: 'hi', permission: 'read', attachments: ['file_1'], idempotencyKey: 'k1' })).toEqual(run);
    expect((await client.cancelRun('run_1')).state).toBe('cancelled');
    expect(await client.decide('apr_1', 'allow', 'm1')).toEqual({ id: 'apr_1' });
    expect(await client.uploadFile('ses_1', new File(['hi'], 'a b.txt', { type: 'text/plain' }), { idempotencyKey: 'up1' })).toEqual(file);
    const pair = { challenge: 'c'.repeat(43), callback: 'http://127.0.0.1:9/cb', state: 's' };
    expect((await client.pairInfo(pair)).account?.id).toBe('u1');
    expect((await client.approvePair(pair)).redirect).toContain('code=c');
    expect((await client.issueTicket()).ticket).toBe('t');
    expect((await client.siteInfo()).manifestHash).toBe('h');
    expect(client.fileUrl('file_1')).toBe(`${BASE}/api/files/file_1`);
    expect(client.fileUrl('file 1', { inline: true })).toBe(`${BASE}/api/files/file%201?inline=1`);

    const sent = f.calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`);
    expect(sent).toEqual([
      'GET /uncage/api/machines',
      'POST /uncage/api/machines/m%201/revoke',
      'GET /uncage/api/sessions',
      'POST /uncage/api/sessions',
      'POST /uncage/api/sessions/ses_1/settings',
      'POST /uncage/api/sessions/ses_1/runs',
      'POST /uncage/api/runs/run_1/cancel',
      'POST /uncage/api/approvals/apr_1/decision',
      'POST /uncage/api/sessions/ses_1/files',
      `GET /uncage/api/pair?challenge=${'c'.repeat(43)}&callback=http%3A%2F%2F127.0.0.1%3A9%2Fcb&state=s`,
      'POST /uncage/api/pair/approve',
      'POST /uncage/api/pair/tickets',
      'GET /uncage/api/site',
    ]);
    for (const c of f.calls) {
      expect(c.headers.get('authorization')).toBe('Bearer x');
      expect(c.raw?.credentials).toBe('include');
      // Browser POSTs declare JSON (the hub's CSRF guard); the upload declares the file's type instead.
      if (c.method === 'POST' && !c.url.pathname.endsWith('/files')) {
        expect(c.headers.get('content-type')).toBe('application/json');
        expect(() => JSON.parse(c.body!)).not.toThrow();
      }
    }
    const body = (i: number) => JSON.parse(f.calls[i]!.body!);
    expect(body(3)).toEqual({ machineId: 'm1', runtime: 'fake', title: 'T' });
    expect(body(4)).toEqual({ settings: { model: 'opus', effort: null } });
    expect(body(5)).toEqual({ prompt: 'hi', permission: 'read', attachments: ['file_1'], idempotencyKey: 'k1' });
    expect(body(7)).toEqual({ decision: 'allow', machineId: 'm1' });
    expect(body(10)).toEqual(pair);
  });

  it('an error body becomes UncageClientError with the hub code, status and terminal', async () => {
    const f = fakeFetch((c) =>
      c.url.pathname.endsWith('/runs')
        ? json({ code: 'session_busy', message: 'busy', details: { runId: 'run_0' } }, 409)
        : c.url.pathname.endsWith('/sessions')
          ? new Response('<html>bad gateway</html>', { status: 502 })
          : json({ code: 'not_found', message: 'Session not found' }, 404),
    );
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch });
    const busy = await client.startRun('ses_1', { prompt: 'x' }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(UncageClientError);
    expect(busy).toMatchObject({ code: 'session_busy', status: 409, terminal: true, details: { runId: 'run_0' } });
    await expect(client.updateSettings('ses_x', {})).rejects.toMatchObject({ code: 'not_found', status: 404, terminal: true });
    await expect(client.listSessions()).rejects.toMatchObject({ code: 'http_error', status: 502, terminal: false });
  });

  it('a network failure becomes a non-terminal network_error', async () => {
    const client = createUncageClient({
      baseUrl: BASE,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(client.machines()).rejects.toMatchObject({ code: 'network_error', terminal: false });
  });

  it('a throwing headers() rejects with headers_failed', async () => {
    const client = createUncageClient({
      baseUrl: BASE,
      fetch: fakeFetch(() => json({ machines: [] })).fetch,
      headers: async () => {
        throw new Error('refresh failed');
      },
    });
    await expect(client.machines()).rejects.toMatchObject({ code: 'headers_failed', terminal: false });
  });

  it('startRun retry reuses the idempotency key (generated when absent)', async () => {
    let n = 0;
    const f = fakeFetch(() => {
      n++;
      if (n === 1) throw new TypeError('connection reset');
      if (n === 2) return new Response('upstream', { status: 503 });
      return json({ run }, 202);
    });
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch });
    expect(await client.startRun('ses_1', { prompt: 'hi' })).toEqual(run);
    const keys = f.calls.map((c) => JSON.parse(c.body!).idempotencyKey as string);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    // A second call gets a fresh key.
    await client.startRun('ses_1', { prompt: 'hi' });
    expect(JSON.parse(f.calls[3]!.body!).idempotencyKey).not.toBe(keys[0]);
  });

  it('startRun does not retry a 4xx and gives up after 3 attempts', async () => {
    const f409 = fakeFetch(() => json({ code: 'session_busy', message: 'busy' }, 409));
    await expect(createUncageClient({ baseUrl: BASE, fetch: f409.fetch }).startRun('ses_1', { prompt: 'x' })).rejects.toMatchObject({ code: 'session_busy' });
    expect(f409.calls).toHaveLength(1);
    const down = fakeFetch(() => {
      throw new TypeError('down');
    });
    await expect(createUncageClient({ baseUrl: BASE, fetch: down.fetch }).startRun('ses_1', { prompt: 'x' })).rejects.toMatchObject({ code: 'network_error' });
    expect(down.calls).toHaveLength(3);
  });

  it('uploadFile sends x-uncage-upload, filename and idempotency-key', async () => {
    let n = 0;
    const seen: Array<{ headers: Headers; body: unknown }> = [];
    const client = createUncageClient({
      baseUrl: BASE,
      fetch: async (_u, init) => {
        seen.push({ headers: new Headers(init?.headers), body: init?.body });
        if (++n === 1) throw new TypeError('reset');
        return json({ file }, 201);
      },
    });
    const name = 'résumé "final"\n../x.png';
    const blob = new File([new Uint8Array([1, 2, 3])], name, { type: '' });
    expect(await client.uploadFile('ses_1', blob)).toEqual(file);
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.headers.get('x-uncage-upload')).toBe('1');
      expect(s.headers.get('x-uncage-filename')).toBe(encodeURIComponent(name));
      expect(decodeURIComponent(s.headers.get('x-uncage-filename')!)).toBe(name);
      // An empty browser type falls back by extension.
      expect(s.headers.get('content-type')).toBe('image/png');
      expect(s.body).toBe(blob);
    }
    expect(seen[0]!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[1]!.headers.get('idempotency-key')).toBe(seen[0]!.headers.get('idempotency-key'));
  });

  it('uploadFile honours an explicit idempotency key and an abort signal', async () => {
    const f = fakeFetch(() => json({ file }, 201));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch });
    await client.uploadFile('ses_1', new File(['x'], 'x.bin', { type: 'application/x-thing' }), { idempotencyKey: 'mine' });
    expect(f.calls[0]!.headers.get('idempotency-key')).toBe('mine');
    expect(f.calls[0]!.headers.get('content-type')).toBe('application/x-thing');
    const ac = new AbortController();
    ac.abort();
    await expect(client.uploadFile('ses_1', new File(['x'], 'x.bin'), { signal: ac.signal })).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  });

  it('413 file_too_large is terminal', async () => {
    const client = createUncageClient({ baseUrl: BASE, fetch: fakeFetch(() => json({ code: 'file_too_large', message: 'big' }, 413)).fetch });
    await expect(client.uploadFile('ses_1', new File(['x'], 'x'))).rejects.toMatchObject({ code: 'file_too_large', status: 413, terminal: true });
  });

  it('a 2xx body of the wrong shape is invalid_response', async () => {
    const client = createUncageClient({ baseUrl: BASE, fetch: fakeFetch(() => json({ nope: 1 })).fetch });
    await expect(client.machines()).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('subscribe (fake hub)', () => {
  it.each(['sse', 'poll'] as const)('exempts %s subscriptions from the REST deadline', async (transport) => {
    vi.useFakeTimers();
    const f = fakeFetch(() => new Promise<Response>((resolve) => setTimeout(
      () => resolve(transport === 'sse' ? sseResponse(frame(ev(1))) : json({ events: [ev(1)] })),
      100,
    )));
    const result = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch, requestTimeoutMs: 10, transport }).subscribe('ses_1', result.h);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(result.events.map((event) => event.seq)).toEqual([1]);
      expect(result.errors).toEqual([]);
    } finally {
      sub.close();
    }
  });

  it('resumes polling on a platform without response streams', async () => {
    vi.useFakeTimers();
    const f = fakeFetch((call) => isSse(call) ? new Response(null) : json({ events: [] }));
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', collect().h);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls.map(isSse)).toEqual([true, false]);
      sub.pause();
      sub.resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.calls.map(isSse)).toEqual([true, false, false]);
    } finally {
      sub.close();
    }
  });

  it('streams SSE with Accept, Last-Event-ID and after=; dedupes by seq', async () => {
    const s = pushStream();
    const f = fakeFetch((c) => (isSse(c) ? sseResponse(s.stream) : json({ events: [] })));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch });
    const r = collect();
    const sub = client.subscribe('ses_1', r.h, { after: 3 });
    await vi.waitFor(() => expect(r.states).toContain('live'));
    expect(f.calls[0]!.url.pathname).toBe('/uncage/api/sessions/ses_1/events');
    expect(f.calls[0]!.url.searchParams.get('after')).toBe('3');
    expect(f.calls[0]!.headers.get('last-event-id')).toBe('3');
    s.push(frame(ev(2)) + frame(ev(4)) + frame(ev(4)) + ': ping\n\n' + frame(ev(5)));
    await vi.waitFor(() => expect(r.events.map((e) => e.seq)).toEqual([4, 5]));
    expect(sub.cursor).toBe(5);
    sub.close();
    expect(f.calls[0]!.signal?.aborted).toBe(true);
  });

  it('unknown event type is delivered, not thrown (I5)', async () => {
    const future = { ...ev(1, 'future.thing', { anything: [1, 2] }), extra: { x: 1 } };
    const f = fakeFetch((_c, i) => sseResponse(i === 0 ? `id: 1\nevent: future.thing\ndata: ${JSON.stringify(future)}\n\n` + frame(ev(2)) : pushStream().stream));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toEqual(['future.thing', 'message.delta']));
    expect(r.events[0]).toEqual(future);
    expect(r.errors).toEqual([]);
    sub.close();
  });

  it('a malformed frame is skipped with one warning; a throwing onEvent does not stop the stream', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = pushStream();
    const f = fakeFetch(() => sseResponse(s.stream));
    const seen: number[] = [];
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', {
      onEvent: (e) => {
        seen.push(e.seq);
        if (e.seq === 1) throw new Error('consumer bug');
      },
    });
    const thrown: unknown[] = [];
    const onUncaught = (e: unknown) => void thrown.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      s.push('data: {not json\n\n' + 'data: {"seq":"x"}\n\n' + frame(ev(1)) + frame(ev(2)));
      await vi.waitFor(() => expect(seen).toEqual([1, 2]));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(f.calls).toHaveLength(1);
      await vi.waitFor(() => expect(thrown).toHaveLength(1));
    } finally {
      process.off('uncaughtException', onUncaught);
      sub.close();
    }
    expect(error).toHaveBeenCalled();
  });

  it('normal stream end resumes from the cursor immediately', async () => {
    vi.useFakeTimers();
    const f = fakeFetch((c, i) => (i === 0 ? sseResponse(frame(ev(1)) + frame(ev(2))) : i === 1 ? sseResponse(pushStream().stream) : json({ events: [] })));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    // No timer advances: the resume must not wait on any backoff.
    await vi.waitFor(() => expect(f.calls).toHaveLength(2), { interval: 1 });
    expect(r.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(isSse(f.calls[1]!)).toBe(true);
    expect(f.calls[1]!.headers.get('last-event-id')).toBe('2');
    expect(f.calls[1]!.url.searchParams.get('after')).toBe('2');
    expect(r.states).not.toContain('reconnecting');
    sub.close();
  });

  it('an empty stream that ends at once is a failure (no spin)', async () => {
    vi.useFakeTimers();
    const f = fakeFetch(() => sseResponse(''));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch, transport: 'sse' }).subscribe('ses_1', r.h);
    await flush(50);
    expect(f.calls).toHaveLength(1);
    expect(r.states).toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(800);
    expect(f.calls).toHaveLength(2);
    sub.close();
  });

  it('falls back to long-poll when the body is not streamable (no body / no getReader)', async () => {
    for (const unstreamable of [
      () => new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      () => {
        const res = new Response('', { status: 200 });
        Object.defineProperty(res, 'body', { value: { cancel: async () => undefined } });
        return res;
      },
    ]) {
      const f = fakeFetch((c) => {
        if (isSse(c)) return unstreamable();
        const after = Number(c.url.searchParams.get('after'));
        return after < 3 ? json({ events: [ev(after + 1)] }) : new Promise<Response>(() => undefined);
      });
      const r = collect();
      const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
      await vi.waitFor(() => expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3]));
      expect(f.calls.filter(isSse)).toHaveLength(1);
      const polls = f.calls.filter((c) => !isSse(c));
      for (const p of polls) {
        expect(p.url.pathname).toBe('/uncage/api/sessions/ses_1/events');
        expect(p.url.searchParams.get('wait')).toBe('25');
        expect(p.headers.get('accept')).toBe('application/json');
      }
      expect(polls.map((p) => p.url.searchParams.get('after'))).toEqual(['0', '1', '2', '3']);
      expect(r.states).toContain('polling');
      expect(r.states).not.toContain('live');
      sub.close();
    }
  });

  it('SSE that fails twice in a row falls back to long-poll', async () => {
    vi.useFakeTimers();
    const f = fakeFetch((c) => {
      if (isSse(c)) throw new TypeError('blocked by proxy');
      return json({ events: [ev(1)] });
    });
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls.slice(0, 3).map(isSse)).toEqual([true, true, false]);
    expect(r.events[0]?.seq).toBe(1);
    const beforeResume = f.calls.length;
    sub.pause();
    sub.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls.slice(beforeResume).map(isSse)).toEqual([false]);
    sub.close();
  });

  it("transport: 'poll' never opens SSE; 'sse' never polls", async () => {
    const p = fakeFetch(() => json({ events: [ev(1)] }));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: p.fetch, transport: 'poll' }).subscribe('ses_1', r.h);
    await vi.waitFor(() => expect(r.events).toHaveLength(1));
    sub.close();
    expect(p.calls.some(isSse)).toBe(false);

    vi.useFakeTimers();
    const s = fakeFetch(() => new Response(null, { status: 200 }));
    const r2 = collect();
    const sub2 = createUncageClient({ baseUrl: BASE, fetch: s.fetch, transport: 'sse' }).subscribe('ses_1', r2.h);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.calls.every(isSse)).toBe(true);
    expect(r2.errors[0]).toMatchObject({ code: 'stream_unsupported', terminal: false });
    sub2.close();
  });

  it('long-poll sends wait=25 and works against a hub that ignores wait', async () => {
    vi.useFakeTimers();
    let t0 = Date.now();
    // An older hub: answers at once, empty, whatever `wait` says; an event shows up after 5 s.
    const f = fakeFetch((c) => {
      const after = Number(c.url.searchParams.get('after'));
      return json({ events: Date.now() - t0 >= 5_000 && after < 1 ? [ev(1)] : [] });
    });
    const r = collect();
    t0 = Date.now();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch, transport: 'poll' }).subscribe('ses_1', r.h);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.events.map((e) => e.seq)).toEqual([1]);
    // Paced to about one request a second, not a hot loop.
    expect(f.calls.length).toBeGreaterThanOrEqual(8);
    expect(f.calls.length).toBeLessThanOrEqual(12);
    expect(f.calls.every((c) => c.url.searchParams.get('wait') === '25')).toBe(true);
    expect(r.states).not.toContain('reconnecting');
    sub.close();
  });

  for (const status of [401, 403, 404]) {
    it(`${status} is terminal and stops`, async () => {
      vi.useFakeTimers();
      const code = status === 404 ? 'not_found' : 'unauthorized';
      const f = fakeFetch(() => json({ code, message: 'no' }, status));
      const r = collect();
      const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.calls).toHaveLength(1);
      expect(r.states.at(-1)).toBe('failed');
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toMatchObject({ code, status, terminal: true });
      sub.close();
    });
  }

  it('401 on a long-poll is terminal too', async () => {
    vi.useFakeTimers();
    const f = fakeFetch(() => json({ code: 'unauthorized', message: 'Sign in required' }, 401));
    const r = collect();
    createUncageClient({ baseUrl: BASE, fetch: f.fetch, transport: 'poll' }).subscribe('ses_1', r.h);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls).toHaveLength(1);
    expect(r.states.at(-1)).toBe('failed');
  });

  it('10 consecutive network failures end in offline; reconnect() resumes', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let down = true;
    const times: number[] = [];
    const f = fakeFetch((c) => {
      times.push(Date.now());
      if (down) throw new TypeError('network down');
      return isSse(c) ? sseResponse(frame(ev(8)) + frame(ev(9))) : json({ events: [] });
    });
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h, { after: 7 });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(f.calls).toHaveLength(10);
    // Backoff 0.5 s doubling, capped at 30 s.
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(gaps[0]).toBe(500);
    expect(gaps[1]).toBe(1000);
    expect(Math.max(...gaps)).toBe(30_000);
    expect(r.states.at(-1)).toBe('offline');
    expect(r.states.filter((s) => s === 'reconnecting').length).toBeGreaterThanOrEqual(1);
    const terminal = r.errors.filter((e) => e.terminal);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.code).toBe('offline');
    // Non-terminal errors are reported once per failure streak.
    expect(r.errors.filter((e) => !e.terminal)).toHaveLength(1);

    down = false;
    sub.reconnect();
    await vi.advanceTimersByTimeAsync(100);
    expect(r.events.map((e) => e.seq)).toEqual([8, 9]);
    // After the 2 SSE failures it was polling; reconnect() tries SSE again from the cursor.
    expect(isSse(f.calls[10]!)).toBe(true);
    expect(f.calls[10]!.url.searchParams.get('after')).toBe('7');
    expect(r.states).toContain('live');
    sub.close();
  });

  it('a stream that delivered bytes and then dropped retries after a short backoff from the cursor', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const first = pushStream();
    const f = fakeFetch((c, i) => (i === 0 ? sseResponse(first.stream) : i === 1 ? sseResponse(frame(ev(2)) + frame(ev(3))) : sseResponse(pushStream().stream)));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    await flush(50);
    first.push(frame(ev(1)) + 'id: 2\ndata: {"seq":2,"sessi'); // cut mid-frame
    await flush(50);
    first.error(new TypeError('terminated'));
    await flush(50);
    expect(r.states.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(500);
    expect(f.calls[1]!.headers.get('last-event-id')).toBe('1');
    await flush(50);
    expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(r.states.at(-1)).toBe('live');
    sub.close();
  });

  it('a silent stream (no bytes past the watchdog) is dropped and resumed', async () => {
    vi.useFakeTimers();
    const silent = pushStream();
    const f = fakeFetch((_c, i) => (i === 0 ? sseResponse(silent.stream) : sseResponse(pushStream().stream)));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    await flush(50);
    silent.push(': ping\n\n');
    await vi.advanceTimersByTimeAsync(44_000);
    expect(f.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.calls[0]!.signal?.aborted).toBe(true);
    expect(f.calls.length).toBeGreaterThanOrEqual(2);
    sub.close();
  });

  it('pause closes the stream and resume continues from the cursor', async () => {
    // The first stream stays open after its two events; the resumed one replays 2 (deduped) and adds 3.
    const first = pushStream();
    const g = fakeFetch((_c, i) => (i === 0 ? sseResponse(first.stream) : i === 1 ? sseResponse(frame(ev(2)) + frame(ev(3))) : sseResponse(pushStream().stream)));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: g.fetch }).subscribe('ses_1', r.h);
    first.push(frame(ev(1)) + frame(ev(2)));
    await vi.waitFor(() => expect(r.events).toHaveLength(2));
    sub.pause();
    expect(g.calls[0]!.signal?.aborted).toBe(true);
    expect(r.states.at(-1)).toBe('paused');
    await new Promise((res) => setTimeout(res, 50));
    expect(g.calls).toHaveLength(1);
    sub.resume();
    await vi.waitFor(() => expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3]));
    expect(g.calls[1]!.headers.get('last-event-id')).toBe('2');
    sub.close();
    const n = g.calls.length;
    sub.resume();
    sub.reconnect();
    await new Promise((res) => setTimeout(res, 20));
    expect(g.calls).toHaveLength(n);
  });

  describe('close()/pause() inside onEvent stop delivery at once', () => {
    const three = () => [ev(1), ev(2), ev(3)];
    const sseChunk = () => sseResponse(three().map(frame).join(''));
    const pollBatch = () => json({ events: three() });
    const paths = [
      ['SSE', 'sse', sseChunk],
      ['long-poll', 'poll', pollBatch],
    ] as const;

    for (const [name, transport, first] of paths) {
      it(`close() at seq 1 delivers nothing more (${name})`, async () => {
        const g = fakeFetch((_c, i) => (i === 0 ? first() : transport === 'poll' ? new Promise<Response>(() => undefined) : sseResponse(pushStream().stream)));
        const seen: number[] = [];
        const states: ConnectionState[] = [];
        const sub: ReturnType<ReturnType<typeof createUncageClient>['subscribe']> = createUncageClient({ baseUrl: BASE, fetch: g.fetch, transport }).subscribe('ses_1', {
          onEvent: (e) => {
            seen.push(e.seq);
            sub.close();
          },
          onState: (s) => void states.push(s),
        });
        await vi.waitFor(() => expect(seen).toEqual([1]));
        await new Promise((r) => setTimeout(r, 50));
        expect(seen).toEqual([1]);
        expect(sub.cursor).toBe(1);
        expect(states).not.toContain('paused');
        const n = g.calls.length;
        await new Promise((r) => setTimeout(r, 30));
        expect(g.calls).toHaveLength(n);
      });

      it(`pause() at seq 2 keeps the cursor at 2 and resume() continues at 3 (${name})`, async () => {
        const g = fakeFetch((_c, i) => (i === 0 ? first() : transport === 'poll' ? json({ events: three() }) : sseResponse(sseChunk().body!)));
        const seen: number[] = [];
        const states: ConnectionState[] = [];
        const sub: ReturnType<ReturnType<typeof createUncageClient>['subscribe']> = createUncageClient({ baseUrl: BASE, fetch: g.fetch, transport }).subscribe('ses_1', {
          onEvent: (e) => {
            seen.push(e.seq);
            if (e.seq === 2) sub.pause();
          },
          onState: (s) => void states.push(s),
        });
        await vi.waitFor(() => expect(states.at(-1)).toBe('paused'));
        await new Promise((r) => setTimeout(r, 50));
        expect(seen).toEqual([1, 2]);
        expect(sub.cursor).toBe(2);
        const n = g.calls.length;
        expect(n).toBe(1);
        sub.resume();
        await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
        expect(sub.cursor).toBe(3);
        expect(g.calls[1]!.url.searchParams.get('after')).toBe('2');
        sub.close();
      });
    }
  });

  it('pause() does not revive a terminal failed subscription', async () => {
    const g = fakeFetch(() => json({ code: 'not_found', message: 'no' }, 404));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: g.fetch }).subscribe('ses_1', r.h);
    await vi.waitFor(() => expect(r.states.at(-1)).toBe('failed'));
    sub.pause();
    sub.resume();
    await new Promise((res) => setTimeout(res, 30));
    expect(r.states.at(-1)).toBe('failed');
    expect(g.calls).toHaveLength(1);
  });

  it('pairInfo, issueTicket and siteInfo map a non-JSON 2xx to invalid_response', async () => {
    const c = createUncageClient({ baseUrl: BASE, fetch: fakeFetch(() => new Response('<html>', { status: 200 })).fetch });
    const bad = { code: 'invalid_response' };
    await expect(c.pairInfo({ challenge: 'c', callback: 'http://x', state: 's' })).rejects.toMatchObject(bad);
    await expect(c.issueTicket()).rejects.toMatchObject(bad);
    await expect(c.siteInfo()).rejects.toMatchObject(bad);
  });

  it('a throwing headers() counts as a failure and is retried', async () => {
    vi.useFakeTimers();
    let fail = true;
    const f = fakeFetch(() => sseResponse(frame(ev(1))));
    const r = collect();
    const sub = createUncageClient({
      baseUrl: BASE,
      fetch: f.fetch,
      headers: async () => {
        if (fail) throw new Error('token refresh failed');
        return { authorization: 'Bearer t' };
      },
    }).subscribe('ses_1', r.h);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.calls).toHaveLength(0);
    expect(r.errors[0]).toMatchObject({ code: 'headers_failed', terminal: false });
    fail = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.events.map((e) => e.seq)).toEqual([1]);
    expect(f.calls[0]!.headers.get('authorization')).toBe('Bearer t');
    sub.close();
  });

  it('a hung fetch that ignores its abort signal does not hold up close() or reconnect()', async () => {
    let n = 0;
    const f = fakeFetch(() => (++n === 1 ? new Promise<Response>(() => undefined) : sseResponse(frame(ev(1)))));
    const r = collect();
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', r.h);
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    sub.reconnect();
    await vi.waitFor(() => expect(r.events).toHaveLength(1));
    sub.close();
  });
});
