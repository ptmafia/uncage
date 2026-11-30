import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PROTOCOL, type AgentHelloRequest } from '@uncage/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { autoTransport, TransportError, wsTransport } from './index.js';

const hello: AgentHelloRequest = { protocol: PROTOCOL, agentVersion: '1.0.0', name: 'box', os: 'linux', runtimes: [] };

let server: Server | undefined;
let wss: WebSocketServer | undefined;
afterEach(async () => {
  for (const c of wss?.clients ?? []) c.terminate();
  wss?.close();
  wss = undefined;
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  }
});

const listen = async (s: Server) => {
  server = s;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `127.0.0.1:${(s.address() as AddressInfo).port}`;
};

/** A hub that welcomes the hello and then goes silent: no replies, no pongs, no pings (a half-open peer). */
async function silentHub(): Promise<{ url: string; sockets: WebSocket[] }> {
  const sockets: WebSocket[] = [];
  wss = new WebSocketServer({ noServer: true, autoPong: false });
  const s = createServer();
  s.on('upgrade', (req, socket, head) =>
    wss!.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (data) => {
        const f = JSON.parse(String(data)) as { t: string; id: string };
        if (f.t === 'hello') ws.send(JSON.stringify({ v: [1, 0], t: 'welcome', id: f.id, protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 }));
      });
    }),
  );
  return { url: `ws://${await listen(s)}/uncage/agent/ws`, sockets };
}

describe('wsTransport liveness', () => {
  it('a silent connection is terminated after idleTimeoutMs and a pending pull rejects unavailable', async () => {
    const { url } = await silentHub();
    const t = wsTransport({ url, token: 't', idleTimeoutMs: 300 });
    await t.hello(hello);
    const t0 = Date.now();
    const e = await t.pull(0, new AbortController().signal).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(TransportError);
    expect((e as TransportError).kind).toBe('unavailable');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect((await t.post(0, []).catch((err: unknown) => err) as TransportError).kind).toBe('unavailable');
    await t.close();
  });

  it('pings the hub, so a peer that answers pongs stays connected past idleTimeoutMs', async () => {
    wss = new WebSocketServer({ noServer: true }); // autoPong on
    const s = createServer();
    s.on('upgrade', (req, socket, head) =>
      wss!.handleUpgrade(req, socket, head, (ws) =>
        ws.on('message', (data) => {
          const f = JSON.parse(String(data)) as { t: string; id: string; after?: number };
          if (f.t === 'hello') ws.send(JSON.stringify({ v: [1, 0], t: 'welcome', id: f.id, protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 }));
          if (f.t === 'pull') setTimeout(() => ws.send(JSON.stringify({ v: [1, 0], t: 'commands', id: f.id, commands: [] })), 700);
        }),
      ),
    );
    const t = wsTransport({ url: `ws://${await listen(s)}/x`, token: 't', idleTimeoutMs: 300 });
    await t.hello(hello);
    expect(await t.pull(0, new AbortController().signal)).toEqual([]);
    await t.close();
  });
});

describe('wsTransport close', () => {
  it('close during the handshake rejects hello unavailable', async () => {
    const held: Array<{ destroy(): void }> = [];
    const s = createServer();
    s.on('upgrade', (_req, socket) => void held.push(socket)); // never answers the upgrade
    const t = wsTransport({ url: `ws://${await listen(s)}/x`, token: 't' }); // 15 s handshake timeout
    const t0 = Date.now();
    const pending = t.hello(hello).catch((err: unknown) => err);
    await new Promise((r) => setTimeout(r, 50));
    await t.close();
    const e = (await pending) as TransportError;
    expect(e).toBeInstanceOf(TransportError);
    expect(e.kind).toBe('unavailable');
    expect(Date.now() - t0).toBeLessThan(1_000);
    for (const so of held) so.destroy();
  });

  it('close rejects every pending call', async () => {
    const { url } = await silentHub();
    const t = wsTransport({ url, token: 't' });
    await t.hello(hello);
    const calls = [
      t.pull(0, new AbortController().signal),
      t.pull(1, new AbortController().signal),
      t.post(0, []),
      t.post(0, []),
    ].map((p) => p.then(() => 'resolved', (err: unknown) => err));
    await t.close();
    const results = await Promise.all(calls);
    for (const r of results) {
      expect(r).toBeInstanceOf(TransportError);
      expect((r as TransportError).kind).toBe('unavailable');
    }
  });

  it('a non-JSON 502 upgrade body is unavailable', async () => {
    const s = createServer();
    s.on('upgrade', (_req, socket) => {
      const body = '<html>Bad Gateway</html>';
      socket.end(`HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/html\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    });
    const t = wsTransport({ url: `ws://${await listen(s)}/x`, token: 't' });
    const e = (await t.hello(hello).catch((err: unknown) => err)) as TransportError;
    expect(e).toBeInstanceOf(TransportError);
    expect(e.kind).toBe('unavailable');
    expect(e.status).toBe(502);
    expect(e.body).toBeUndefined();
    await t.close();
  });
});

describe('autoTransport refused upgrades', () => {
  /** An HTTP server that refuses upgrades and answers HTTP hello with a welcome. */
  async function refusing(status?: number) {
    let upgrades = 0;
    let hellos = 0;
    const s = createServer((req, res) => {
      hellos++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ protocol: [1, 0], reportCursor: 0, commandCursorHint: 0 }));
    });
    s.on('upgrade', (_req, socket) => {
      upgrades++;
      if (status === undefined) {
        socket.end();
        return;
      }
      const body = JSON.stringify({ code: 'internal', message: 'nope' });
      socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    });
    const host = await listen(s);
    return { hubUrl: `http://${host}/uncage`, counts: () => ({ upgrades, hellos }) };
  }

  for (const status of [404, 405, 426, 501]) {
    it(`falls back to http on ${status} and retries ws after retryWsAfterMs`, async () => {
      const { hubUrl, counts } = await refusing(status);
      // A controlled clock: the retry window depends on elapsed time, not on how fast the hellos run.
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const t = autoTransport({ hubUrl, token: 't', retryWsAfterMs: 100 });
        await t.hello(hello);
        expect(t.kind).toBe('http');
        now += 99;
        await t.hello(hello);
        expect(counts()).toEqual({ upgrades: 1, hellos: 2 });
        now += 1;
        await t.hello(hello);
        expect(counts()).toEqual({ upgrades: 2, hellos: 3 });
        await t.close();
      } finally {
        clock.mockRestore();
      }
    });
  }

  it('uses HTTP when the server closes the upgrade without a response and HTTP hello succeeds', async () => {
    const { hubUrl, counts } = await refusing();
    const t = autoTransport({ hubUrl, token: 't' });
    try {
      await t.hello(hello);
      expect(t.kind).toBe('http');
      await t.hello(hello);
      expect(counts()).toEqual({ upgrades: 1, hellos: 2 });
    } finally {
      await t.close();
    }
  });

  for (const status of [503, 500, 502, 400, 401, 403]) {
    it(`does not fall back on ${status}`, async () => {
      const { hubUrl, counts } = await refusing(status);
      const t = autoTransport({ hubUrl, token: 't' });
      const e = (await t.hello(hello).catch((err: unknown) => err)) as TransportError;
      expect(e).toBeInstanceOf(TransportError);
      expect(e.status).toBe(status);
      expect(t.kind).toBe('ws');
      await t.hello(hello).catch(() => {});
      expect(counts()).toEqual({ upgrades: 2, hellos: 0 });
      await t.close();
    });
  }

  it('passes idleTimeoutMs through to the WebSocket transport', async () => {
    const { url } = await silentHub();
    const t = autoTransport({ hubUrl: 'http://unused.test/uncage', wsUrl: url, token: 't', idleTimeoutMs: 300 });
    await t.hello(hello);
    expect(t.kind).toBe('ws');
    const e = (await t.pull(0, new AbortController().signal).catch((err: unknown) => err)) as TransportError;
    expect(e.kind).toBe('unavailable');
    await t.close();
  });

  it('passes options through to both transports', async () => {
    const { hubUrl } = await refusing(404);
    let fetched = 0;
    const t = autoTransport({
      hubUrl,
      token: 't',
      fetch: (input, init) => (fetched++, fetch(input, init)),
      requestTimeoutMs: 1_000,
      pullTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
    });
    await t.hello(hello);
    expect(fetched).toBe(1);
    await t.close();
  });
});
