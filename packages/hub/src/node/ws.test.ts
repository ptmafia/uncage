import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect as tcpConnect, type AddressInfo, type Socket } from 'node:net';
import { AGENT_WS_CLOSE, MAX_AGENT_FRAME_BYTES, PROTOCOL } from '@uncage/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { memoryBus } from '../bus/index.js';
import { createHub, type Hub } from '../hub.js';
import type { HubStore } from '../store/types.js';
import { insertMachineWithToken } from '../test-helpers.js';
import { attachWebSocket, pgliteHubStore } from './index.js';

const AT = '2026-11-16T00:00:00.000Z';
const machine = (id: string) => ({
  id, userId: 'u1', name: 'old', os: 'old', agentVersion: '0.0.0',
  protocol: [1, 0] as const, createdAt: AT, lastSeenAt: AT,
});

let store: HubStore;
let hub: Hub;
let server: Server;
let base: string;
const detachers: Array<() => Promise<void>> = [];
const clients: WebSocket[] = [];

beforeEach(async () => {
  store = await pgliteHubStore({});
  await insertMachineWithToken(store, 'tok_m1', machine('m1'));
  hub = createHub({ publicUrl: 'https://site.test', getUser: async () => null, store, bus: memoryBus() });
  server = createServer((_req, res) => res.writeHead(404).end());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  for (const d of detachers.splice(0)) await d();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await hub.close();
  await store.close();
});

const attach = async (opts?: Parameters<typeof attachWebSocket>[2]) => {
  const detach = await attachWebSocket(hub, server, opts);
  detachers.push(detach);
  return detach;
};
const connect = (token: string | null = 'tok_m1', path = '/uncage/agent/ws', extra: { autoPong?: boolean } = {}) => {
  const ws = new WebSocket(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, ...extra });
  clients.push(ws);
  return ws;
};
const opened = (ws: WebSocket) =>
  new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
const closedWith = (ws: WebSocket) =>
  new Promise<{ code: number; reason: string }>((r) => ws.once('close', (code, reason) => r({ code, reason: reason.toString() })));
const nextMessage = (ws: WebSocket) =>
  new Promise<Record<string, unknown>>((r) => ws.once('message', (d) => r(JSON.parse(String(d)) as Record<string, unknown>)));
const helloFrame = {
  v: PROTOCOL.max, t: 'hello', id: 'h1',
  protocol: PROTOCOL, agentVersion: '1.2.3', name: 'laptop', os: 'linux', runtimes: [{ id: 'claude' }],
};
const unexpected = (ws: WebSocket) =>
  new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
    ws.once('upgrade', () => reject(new Error('upgraded')));
    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    ws.on('error', () => {});
  });

describe('attachWebSocket', () => {
  it('upgrades with a valid token and exchanges hello/welcome', async () => {
    await attach();
    const ws = connect();
    await opened(ws);
    const reply = nextMessage(ws);
    ws.send(JSON.stringify(helloFrame));
    const welcome = await reply;
    expect(welcome).toMatchObject({ t: 'welcome', id: 'h1', reportCursor: 0 });
  });

  it('treats a binary frame as utf8 text', async () => {
    await attach();
    const ws = connect();
    await opened(ws);
    const reply = nextMessage(ws);
    ws.send(Buffer.from(JSON.stringify(helloFrame)), { binary: true });
    expect(await reply).toMatchObject({ t: 'welcome', id: 'h1' });
  });

  it('refuses a bad token with the hub 401 body and never upgrades', async () => {
    await attach();
    const res = await unexpected(connect('tok_bad'));
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers.connection).toBe('close');
    expect(JSON.parse(res.body)).toEqual({ code: 'unauthorized', message: 'Missing or invalid machine token' });
  });

  it('refuses with 503 and retry-after while the hub closes', async () => {
    await attach();
    await hub.close();
    const res = await unexpected(connect());
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
  });

  it('ignores upgrades on other paths', async () => {
    await attach();
    server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      if (req.url === '/other') socket.end('HTTP/1.1 418 I\'m a Teapot\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    });
    const res = await unexpected(connect('tok_m1', '/other'));
    expect(res.status).toBe(418);
  });

  it('answers 404 and closes a stray upgrade when no other listener exists', async () => {
    await attach();
    expect(server.listenerCount('upgrade')).toBe(1);
    const res = await unexpected(connect('tok_m1', '/elsewhere'));
    expect(res.status).toBe(404);
    expect(res.headers.connection).toBe('close');
  });

  it('a valid-token upgrade with a bad handshake leaves no open channel', async () => {
    const opened: Array<Awaited<ReturnType<Hub['agentChannel']>>> = [];
    const detach = await attachWebSocket(
      {
        basePath: hub.basePath,
        agentChannel: async (req) => {
          const c = await hub.agentChannel(req);
          opened.push(c);
          return c;
        },
      },
      server,
    );
    detachers.push(detach);
    const port = (server.address() as AddressInfo).port;
    const sock = tcpConnect(port, '127.0.0.1');
    const reply = new Promise<string>((resolve) => {
      let text = '';
      sock.setEncoding('utf8');
      sock.on('data', (c: string) => (text += c));
      sock.on('close', () => resolve(text));
      sock.on('error', () => resolve(text));
    });
    // An upgrade with a valid token but no Sec-WebSocket-Key / version: `ws` aborts the handshake.
    sock.write(
      'GET /uncage/agent/ws HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\nauthorization: Bearer tok_m1\r\n\r\n',
    );
    expect(await reply).toMatch(/^HTTP\/1\.1 400/);
    expect(opened).toHaveLength(1);
    const channel = opened[0]!;
    if (channel instanceof Response) throw new Error('expected a channel');
    const ended = await Promise.race([channel.closed, new Promise((r) => setTimeout(() => r('open'), 1_000))]);
    expect(ended).toEqual({ code: 1000, reason: 'closed' });
  });

  it('accepts a custom path', async () => {
    await attach({ path: '/custom/ws' });
    const ws = connect('tok_m1', '/custom/ws');
    await opened(ws);
  });

  it('oversize frame closes 1009', async () => {
    await attach();
    const ws = connect();
    await opened(ws);
    const closed = closedWith(ws);
    ws.send('x'.repeat(MAX_AGENT_FRAME_BYTES + 1));
    expect((await closed).code).toBe(AGENT_WS_CLOSE.tooBig);
  });

  it('closes with the channel code (1008 when the first frame is not hello)', async () => {
    await attach();
    const ws = connect();
    await opened(ws);
    const closed = closedWith(ws);
    const order: string[] = [];
    const reply = nextMessage(ws).then((m) => (order.push('reply'), m));
    void closed.then(() => order.push('close'));
    ws.send(JSON.stringify({ v: PROTOCOL.max, t: 'pull', id: 'p1', after: 0 }));
    expect((await closed).code).toBe(AGENT_WS_CLOSE.policy);
    // the error reply goes out before the socket closes
    expect(await reply).toMatchObject({ t: 'error', id: 'p1', status: 400 });
    expect(order).toEqual(['reply', 'close']);
  });

  it('hub.close() closes sockets 1001', async () => {
    await attach();
    const ws = connect();
    await opened(ws);
    const closed = closedWith(ws);
    await hub.close();
    expect((await closed).code).toBe(AGENT_WS_CLOSE.goingAway);
  });

  it('detach stops new upgrades and closes its sockets', async () => {
    const detach = await attach();
    const ws = connect();
    await opened(ws);
    const closed = closedWith(ws);
    await detach();
    expect((await closed).code).toBe(AGENT_WS_CLOSE.goingAway);
    expect(server.listenerCount('upgrade')).toBe(0);
    const late = connect();
    await expect(opened(late)).rejects.toThrow();
  });

  it('a missed pong terminates the socket', async () => {
    await attach({ heartbeatMs: 50 });
    const ws = connect('tok_m1', '/uncage/agent/ws', { autoPong: false });
    await opened(ws);
    const closed = closedWith(ws);
    expect((await closed).code).toBe(1006);
  });

  it('keeps a socket that answers pings', async () => {
    await attach({ heartbeatMs: 30 });
    const ws = connect();
    await opened(ws);
    let closed = false;
    ws.on('close', () => (closed = true));
    await new Promise((r) => setTimeout(r, 250));
    expect(closed).toBe(false);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });
});
