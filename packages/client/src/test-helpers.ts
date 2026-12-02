import type { HubEvent } from '@uncage/protocol';

/** Test-only helpers (not exported from the package). */

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const ev = (seq: number, type = 'message.delta', payload: unknown = { messageId: 'm1', chunkIndex: seq, text: `t${seq}` }): HubEvent => ({
  seq,
  sessionId: 'ses_1',
  type,
  v: [1, 0],
  at: '2026-11-19T00:00:00.000Z',
  payload,
});

export const frame = (e: HubEvent) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

/** A stream the test pushes text into, then closes or errors. */
export function pushStream() {
  const enc = new TextEncoder();
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      c = ctl;
    },
  });
  return {
    stream,
    push(s: string) {
      c.enqueue(enc.encode(s));
    },
    close() {
      c.close();
    },
    error(e: unknown = new TypeError('terminated')) {
      c.error(e);
    },
  };
}

export const sseResponse = (body: ReadableStream<Uint8Array> | string): Response =>
  new Response(typeof body === 'string' ? new TextEncoder().encode(body) : body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

export type Call = { url: URL; method: string; headers: Headers; body: string | undefined; signal: AbortSignal | undefined; raw: RequestInit | undefined };

/** A recording fetch: `handler` answers each call (in order); `calls` holds what was sent. */
export function fakeFetch(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'https://site.test');
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const call: Call = { url, method: init?.method ?? 'GET', headers, body, signal: init?.signal ?? undefined, raw: init };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

export const isSse = (c: Call) => (c.headers.get('accept') ?? '').includes('text/event-stream');
