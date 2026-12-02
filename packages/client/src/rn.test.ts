import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUncageClient, parseSSE, type HubEvent, type RNFile } from './index.js';
import { ev, fakeFetch, frame, isSse, json, sseResponse } from './test-helpers.js';

/**
 * A simulated React Native (Hermes + expo/fetch) environment: no `location`, `localStorage`,
 * `EventSource`, `TextDecoder` or `crypto.randomUUID`; the app passes its own fetch and a bearer
 * token through async `headers()`.
 */
const BASE = 'https://site.test/uncage';
const file = { id: 'file_1', sessionId: 'ses_1', name: 'p.jpg', mediaType: 'image/jpeg', bytes: 3, sha256: 'a'.repeat(64), state: 'ready', origin: 'upload', createdAt: 'x' };

beforeEach(() => {
  vi.stubGlobal('location', undefined);
  vi.stubGlobal('localStorage', undefined);
  vi.stubGlobal('EventSource', undefined);
  vi.stubGlobal('crypto', {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('@uncage/client in React Native', () => {
  it('streams events with a body-reader fetch, no EventSource and no TextDecoder', async () => {
    // Built before TextDecoder goes away (Node's own Response needs it; Hermes' does not).
    const bytes = new TextEncoder().encode(frame(ev(1, 'message.delta', { messageId: 'm', chunkIndex: 0, text: '你好🙂' })));
    const responses = [0, 1].map(() => {
      const res = new Response(null, { status: 200 });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          // Split inside the emoji.
          c.enqueue(bytes.slice(0, bytes.length - 8));
          c.enqueue(bytes.slice(bytes.length - 8));
        },
      });
      Object.defineProperty(res, 'body', { value: body });
      return res;
    });
    vi.stubGlobal('TextDecoder', undefined);
    const f = fakeFetch((_c, i) => responses[i] ?? new Promise<Response>(() => undefined));
    const events: HubEvent[] = [];
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', { onEvent: (e) => void events.push(e) });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect((events[0]!.payload as { text: string }).text).toBe('你好🙂');
    sub.close();
  });

  it('async headers are awaited on every request and stream; no cookies are assumed', async () => {
    let n = 0;
    const f = fakeFetch((c) => (isSse(c) ? sseResponse(frame(ev(1))) : json({ machines: [] })));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch, headers: async () => ({ authorization: `Bearer t${++n}` }) });
    await client.machines();
    const events: HubEvent[] = [];
    const sub = client.subscribe('ses_1', { onEvent: (e) => void events.push(e) });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    sub.close();
    expect(f.calls[0]!.headers.get('authorization')).toBe('Bearer t1');
    expect(f.calls[1]!.headers.get('authorization')).toBe('Bearer t2');
    expect(f.calls[0]!.raw?.credentials).toBeUndefined();
  });

  it('startRun and uploads work without crypto.randomUUID (Hermes)', async () => {
    const f = fakeFetch(() => json({ run: { id: 'run_1', sessionId: 'ses_1', state: 'queued', createdAt: 'x' } }, 202));
    await createUncageClient({ baseUrl: BASE, fetch: f.fetch }).startRun('ses_1', { prompt: 'x' });
    expect(JSON.parse(f.calls[0]!.body!).idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('uploadFile sends x-uncage-upload, filename and idempotency-key; RN file objects work', async () => {
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      reads.push(u);
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const sent: Array<{ headers: Headers; body: unknown }> = [];
    const client = createUncageClient({
      baseUrl: BASE,
      fetch: async (_u, i) => {
        sent.push({ headers: new Headers(i?.headers), body: i?.body });
        return json({ file }, 201);
      },
    });
    const picked: RNFile = { uri: 'file:///cache/p.jpg', name: 'p.jpg', type: 'image/jpg' };
    expect(await client.uploadFile('ses_1', picked)).toEqual(file);
    expect(reads).toEqual(['file:///cache/p.jpg']);
    const s = sent[0]!;
    expect(s.headers.get('x-uncage-upload')).toBe('1');
    expect(s.headers.get('x-uncage-filename')).toBe('p.jpg');
    expect(s.headers.get('content-type')).toBe('image/jpeg');
    expect(s.headers.get('idempotency-key')).toBeTruthy();
    expect(s.body).toBeInstanceOf(Blob);
    expect((s.body as Blob).size).toBe(3);
  });

  it('an unreadable RN file reference rejects before uploading', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Network request failed');
    });
    const f = fakeFetch(() => json({ file }, 201));
    const client = createUncageClient({ baseUrl: BASE, fetch: f.fetch });
    await expect(client.uploadFile('ses_1', { uri: 'content://x', name: 'x', type: '' })).rejects.toMatchObject({ code: 'network_error' });
    expect(f.calls).toHaveLength(0);
  });

  it('an RN upload aborted while the file is being read never starts the upload', async () => {
    const ac = new AbortController();
    vi.stubGlobal('fetch', async () => {
      ac.abort();
      return new Response(new Uint8Array([1]));
    });
    const f = fakeFetch(() => json({ file }, 201));
    await expect(createUncageClient({ baseUrl: BASE, fetch: f.fetch }).uploadFile('ses_1', { uri: 'file:///x', name: 'x', type: 'a/b' }, { signal: ac.signal })).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });

  it('an older RN fetch with no streaming body polls instead', async () => {
    const f = fakeFetch((c) => (isSse(c) ? new Response(null, { status: 200 }) : Number(c.url.searchParams.get('after')) < 2 ? json({ events: [ev(Number(c.url.searchParams.get('after')) + 1)] }) : new Promise<Response>(() => undefined)));
    const events: HubEvent[] = [];
    const sub = createUncageClient({ baseUrl: BASE, fetch: f.fetch }).subscribe('ses_1', { onEvent: (e) => void events.push(e) });
    await vi.waitFor(() => expect(events.map((e) => e.seq)).toEqual([1, 2]));
    sub.close();
  });
});

describe('parseSSE without TextDecoder', () => {
  beforeEach(() => vi.stubGlobal('TextDecoder', undefined));

  const collect = async (chunks: Uint8Array[]) => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    });
    const out: string[] = [];
    for await (const f of parseSSE(stream)) out.push(f.data);
    return out;
  };

  it('decodes split multi-byte UTF-8', async () => {
    const bytes = new Uint8Array([...'data: '].map((c) => c.charCodeAt(0)).concat([0xe4, 0xbd, 0xa0, 0xf0, 0x9f, 0x99, 0x82, 0x0a, 0x0a]));
    for (let i = 1; i < bytes.length; i++) {
      expect(await collect([bytes.slice(0, i), bytes.slice(i)])).toEqual(['你🙂']);
    }
  });

  it('replaces invalid and truncated sequences with U+FFFD', async () => {
    const prefix = [...'data: '].map((c) => c.charCodeAt(0));
    expect(await collect([new Uint8Array([...prefix, 0xc0, 0x41, 0xe4, 0xbd, 0x0a, 0x0a])])).toEqual(['�A�']);
  });
});
