import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Hub } from '../hub.js';
import { toNodeHandler } from './index.js';

type Handle = Hub['handle'];
let server: Server | undefined;

afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

async function serve(handle: Handle, next?: () => void): Promise<string> {
  const handler = toNodeHandler({ handle, basePath: '/uncage' });
  server = createServer((req, res) => handler(req, res, next ? () => { next(); res.writeHead(299).end('next'); } : undefined));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const get = (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpRequest(url, { method: init.method ?? 'GET', headers: init.headers }, resolve);
    req.on('error', reject);
    req.end(init.body);
  });
const readAll = (res: IncomingMessage) =>
  new Promise<string>((r) => {
    let s = '';
    res.setEncoding('utf8');
    res.on('data', (c: string) => (s += c));
    res.on('end', () => r(s));
  });

describe('toNodeHandler', () => {
  it('builds the Request (method, url, headers, streamed body) and writes the Response', async () => {
    let seen: { method: string; url: string; auth: string | null; body: string } | undefined;
    const url = await serve(async (req) => {
      seen = { method: req.method, url: req.url, auth: req.headers.get('authorization'), body: await req.text() };
      return new Response('{"ok":true}', { status: 201, headers: { 'content-type': 'application/json', 'x-a': 'b' } });
    });
    const res = await get(`${url}/uncage/x?y=1`, { method: 'POST', body: '{"a":1}', headers: { authorization: 'Bearer t', 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(201);
    expect(res.headers['x-a']).toBe('b');
    expect(await readAll(res)).toBe('{"ok":true}');
    expect(seen).toEqual({ method: 'POST', url: `${url}/uncage/x?y=1`, auth: 'Bearer t', body: '{"a":1}' });
  });

  it('toNodeHandler streams SSE before the stream ends', async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c) });
    const url = await serve(async () => {
      ctrl.enqueue(new TextEncoder().encode('data: one\n\n'));
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const res = await get(`${url}/uncage/events`);
    expect(res.headers['content-type']).toBe('text/event-stream');
    res.setEncoding('utf8');
    const first = await new Promise<string>((r) => res.once('data', (c: string) => r(c)));
    expect(first).toBe('data: one\n\n');
    expect(res.complete).toBe(false);
    const rest = readAll(res);
    ctrl.enqueue(new TextEncoder().encode('data: two\n\n'));
    ctrl.close();
    expect(await rest).toBe('data: two\n\n');
  });

  it('toNodeHandler aborts the request signal on client disconnect', async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    let handled!: () => void;
    const called = new Promise<void>((r) => (handled = r));
    const url = await serve(async (req) => {
      signal = req.signal;
      handled();
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode('data: x\n\n')),
        cancel: () => void (cancelled = true),
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const res = await get(`${url}/uncage/events`);
    await called;
    await new Promise<void>((r) => res.once('data', () => r()));
    res.destroy();
    await expect.poll(() => signal?.aborted).toBe(true);
    await expect.poll(() => cancelled).toBe(true);
  });

  it('toNodeHandler passes non-hub paths to next()', async () => {
    let nexted = 0;
    const url = await serve(async () => null, () => void nexted++);
    const res = await get(`${url}/elsewhere`);
    expect(res.statusCode).toBe(299);
    expect(await readAll(res)).toBe('next');
    expect(nexted).toBe(1);
  });

  it('passes the root /.well-known/uncage to the hub; a null answer goes to next()', async () => {
    let nexted = 0;
    const url = await serve(async (req) => (new URL(req.url).pathname === '/.well-known/uncage' && req.method === 'GET' ? Response.json({ hub: 'h' }) : null), () => void nexted++);
    const res = await get(`${url}/.well-known/uncage`);
    expect(await readAll(res)).toBe('{"hub":"h"}');
    const post = await get(`${url}/.well-known/uncage`, { method: 'POST', body: 'x' });
    expect(post.statusCode).toBe(299);
    expect(nexted).toBe(1);
  });

  it('leaves the body of a non-hub POST to next() middleware', async () => {
    let handled = 0;
    const handler = toNodeHandler({ handle: async () => (handled++, null), basePath: '/uncage' });
    server = createServer((req, res) =>
      handler(req, res, () => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (c: string) => (body += c));
        req.on('end', () => res.writeHead(200).end(`got:${body}`));
      }),
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const big = 'x'.repeat(256 * 1024);
    for (const path of ['/api/thing', '/uncage-other/x']) {
      const res = await get(`${url}${path}`, { method: 'POST', body: big, headers: { 'content-type': 'text/plain' } });
      expect(await readAll(res)).toBe(`got:${big}`);
    }
    expect(handled).toBe(0);
  });

  it('does not consume the body when the hub returns null for an in-base path', async () => {
    const handler = toNodeHandler({ handle: async () => null, basePath: '/uncage' });
    server = createServer((req, res) =>
      handler(req, res, () => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (c: string) => (body += c));
        req.on('end', () => res.writeHead(200).end(`got:${body}`));
      }),
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await get(`${url}/uncage/nope`, { method: 'POST', body: 'hello', headers: { 'content-type': 'text/plain' } });
    expect(await readAll(res)).toBe('got:hello');
  });

  it('answers 404 for non-hub paths without next', async () => {
    const url = await serve(async () => null);
    const res = await get(`${url}/elsewhere`);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(await readAll(res))).toEqual({ code: 'not_found', message: 'Not found' });
  });

  it('a thrown error in hub.handle is a 500 internal', async () => {
    const url = await serve(async () => {
      throw new Error('boom');
    });
    const res = await get(`${url}/uncage/x`);
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(await readAll(res))).toEqual({ code: 'internal', message: 'Internal error' });
  });

  it('rebuilds a body a JSON body-parser middleware already consumed', async () => {
    let seen: { body: string; length: string | null } | undefined;
    const handler = toNodeHandler({
      handle: async (req) => {
        seen = { body: await req.text(), length: req.headers.get('content-length') };
        return new Response('ok');
      },
      basePath: '/uncage',
    });
    // A minimal express.json(): reads the whole body, sets req.body, then calls the next handler.
    server = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (raw += c));
      req.on('end', () => {
        (req as IncomingMessage & { body?: unknown }).body = JSON.parse(raw) as unknown;
        handler(req, res);
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await get(`${url}/uncage/x`, { method: 'POST', body: '{ "a" : 1 }', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
    await readAll(res);
    expect(seen).toEqual({ body: '{"a":1}', length: null });
  });

  it('logs an unexpected throw', async () => {
    const warned: unknown[] = [];
    const handler = toNodeHandler(
      { handle: async () => { throw new Error('boom'); }, basePath: '/uncage' },
      { logger: { warn: (msg, data) => void warned.push([msg, data]) } },
    );
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const res = await get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/uncage/x`);
    expect(res.statusCode).toBe(500);
    await readAll(res);
    expect(warned).toEqual([['uncage hub: node request failed', expect.objectContaining({ error: 'Error: boom' })]]);
  });

  it("logs through the hub's logger when given none", async () => {
    const warned: string[] = [];
    const handler = toNodeHandler({
      handle: async () => {
        throw new Error('boom');
      },
      basePath: '/uncage',
      logger: { warn: (msg) => void warned.push(msg) },
    });
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const res = await get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/uncage/x`);
    expect(res.statusCode).toBe(500);
    await readAll(res);
    expect(warned).toEqual(['uncage hub: node request failed']);
  });
});
