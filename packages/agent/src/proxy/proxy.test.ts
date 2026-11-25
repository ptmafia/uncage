import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROXY_MAX_CONNECTIONS, isBlockedAddress, startEgressProxy, type EgressDecision, type EgressProxy } from './proxy.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A TLS-less TCP echo server on 127.0.0.1. */
async function echoServer(): Promise<{ port: number; server: Server }> {
  const server = createServer((s) => {
    s.on('error', () => {});
    s.pipe(s);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { port: (server.address() as AddressInfo).port, server };
}

/** An HTTP origin on 127.0.0.1 that answers with what it received. */
async function httpOrigin(): Promise<{ port: number; server: HttpServer }> {
  const server = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const out = JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out), connection: 'keep-alive', 'x-origin': 'yes' });
      res.end(out);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { port: (server.address() as AddressInfo).port, server };
}

const resolveMap =
  (map: Record<string, string>) =>
  async (host: string): Promise<string> => {
    const ip = map[host];
    if (!ip) throw new Error(`ENOTFOUND ${host}`);
    return ip;
  };

async function proxy(o: Parameters<typeof startEgressProxy>[0]): Promise<{ p: EgressProxy; decisions: EgressDecision[] }> {
  const decisions: EgressDecision[] = [];
  const p = await startEgressProxy({ onDecision: (d) => decisions.push(d), ...o });
  cleanups.push(() => p.close());
  return { p, decisions };
}

/** Open a raw connection to the proxy, send `text`, and read until the response head is complete. */
async function raw(
  target: { port: number } | { path: string },
  text: string | Buffer,
): Promise<{ socket: Socket; status: number; head: string; rest: () => Promise<string> }> {
  const socket = 'port' in target ? connect(target.port, '127.0.0.1') : connect(target.path);
  socket.on('error', () => {});
  cleanups.push(() => void socket.destroy());
  let buf = Buffer.alloc(0);
  const ended = new Promise<void>((r) => socket.once('close', () => r()));
  socket.on('data', (c: Buffer) => (buf = Buffer.concat([buf, c])));
  socket.write(text);
  const deadline = Date.now() + 5000;
  while (buf.indexOf('\r\n\r\n') < 0) {
    if (Date.now() > deadline) throw new Error(`no response head; got ${JSON.stringify(buf.toString())}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  const at = buf.indexOf('\r\n\r\n');
  const head = buf.subarray(0, at).toString();
  const start = at + 4;
  return {
    socket,
    status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]),
    head,
    rest: async () => {
      await ended;
      return buf.subarray(start).toString();
    },
  };
}

async function readUntil(socket: Socket, want: string): Promise<string> {
  let got = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${want}; got ${got}`)), 5000);
    socket.on('data', (c: Buffer) => {
      got += c.toString();
      if (got.includes(want)) {
        clearTimeout(t);
        resolve(got);
      }
    });
  });
}

const closed = (s: Socket): Promise<void> => (s.destroyed ? Promise.resolve() : new Promise((r) => s.once('close', () => r())));

describe('egress proxy', () => {
  it('CONNECT to an allowed host tunnels bytes', async () => {
    const echo = await echoServer();
    const { p, decisions } = await proxy({ allow: [`allowed.test:${echo.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    expect(p.url).toBe(`http://127.0.0.1:${p.port}`);
    expect(p.socketPath).toBeNull();
    const r = await raw({ port: p.port! }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\nHost: allowed.test:${echo.port}\r\n\r\n`);
    expect(r.status).toBe(200);
    const echoed = readUntil(r.socket, 'ping-through-tunnel');
    r.socket.write('ping-through-tunnel');
    expect(await echoed).toContain('ping-through-tunnel');
    expect(decisions).toEqual([{ host: 'allowed.test', port: echo.port, allowed: true, method: 'CONNECT' }]);
  });

  it('CONNECT to an unlisted host gets 403 and is reported', async () => {
    const { p, decisions } = await proxy({ allow: ['allowed.test'], resolve: resolveMap({ 'evil.test': '127.0.0.1' }) });
    const r = await raw({ port: p.port! }, 'CONNECT evil.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(r.status).toBe(403);
    expect(await r.rest()).toBe("uncage: evil.test is not in this site's network allowlist");
    expect(decisions).toEqual([{ host: 'evil.test', port: 443, allowed: false, method: 'CONNECT' }]);
  });

  it('plain HTTP GET via the proxy to an allowed host', async () => {
    const origin = await httpOrigin();
    const { p, decisions } = await proxy({ allow: [`allowed.test:${origin.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    const r = await raw(
      { port: p.port! },
      `GET http://allowed.test:${origin.port}/x?y=1 HTTP/1.1\r\nHost: evil.test\r\nConnection: close, x-secret\r\nX-Secret: s\r\n` +
        `Proxy-Authorization: Basic abc\r\nProxy-Connection: keep-alive\r\nKeep-Alive: timeout=5\r\nX-Keep: k\r\n\r\n`,
    );
    expect(r.status).toBe(200);
    expect(r.head.toLowerCase()).toContain('x-origin: yes');
    const seen = JSON.parse(await r.rest()) as { method: string; url: string; headers: Record<string, string> };
    expect(seen.method).toBe('GET');
    expect(seen.url).toBe('/x?y=1');
    // The Host header is the absolute-form authority, never what the client claimed.
    expect(seen.headers.host).toBe(`allowed.test:${origin.port}`);
    expect(seen.headers['x-keep']).toBe('k');
    for (const h of ['x-secret', 'proxy-authorization', 'proxy-connection', 'keep-alive']) expect(seen.headers[h]).toBeUndefined();
    expect(decisions).toEqual([{ host: 'allowed.test', port: origin.port, allowed: true, method: 'GET' }]);
  });

  it('plain HTTP POST forwards the body', async () => {
    const origin = await httpOrigin();
    const { p } = await proxy({ allow: [`allowed.test:${origin.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    const r = await raw(
      { port: p.port! },
      `POST http://allowed.test:${origin.port}/p HTTP/1.1\r\nHost: allowed.test\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`,
    );
    expect(r.status).toBe(200);
    expect(JSON.parse(await r.rest())).toMatchObject({ method: 'POST', body: 'hello' });
  });

  it('plain HTTP to an unlisted host gets 403, whatever the Host header says', async () => {
    const { p, decisions } = await proxy({ allow: ['allowed.test'], resolve: resolveMap({ 'evil.test': '127.0.0.1' }) });
    const r = await raw({ port: p.port! }, 'GET http://evil.test/ HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n');
    expect(r.status).toBe(403);
    expect(await r.rest()).toBe("uncage: evil.test is not in this site's network allowlist");
    expect(decisions).toEqual([{ host: 'evil.test', port: 80, allowed: false, method: 'GET' }]);
  });

  // Ledger X2: the matcher table lives in trust/hosts.test.ts; this covers only how the proxy reads the wire.
  it('proxy host matching rejects suffix, userinfo and IP tricks', async () => {
    const { p, decisions } = await proxy({ allow: ['api.anthropic.com'], resolve: resolveMap({}) });
    const send = async (line: string): Promise<number> => (await raw({ port: p.port! }, `${line} HTTP/1.1\r\nHost: api.anthropic.com\r\nConnection: close\r\n\r\n`)).status;
    // CONNECT authority.
    expect(await send('CONNECT api.anthropic.com.evil.test:443')).toBe(403);
    expect(await send('CONNECT evil.test:443@api.anthropic.com:443')).toBe(400);
    expect(await send('CONNECT api.anthropic.com')).toBe(400); // no port
    expect(await send('CONNECT 127.0.0.1:443')).toBe(403);
    expect(await send('CONNECT [::1]:443')).toBe(403);
    expect(await send('CONNECT 2130706433:443')).toBe(403);
    // Absolute-form URL.
    expect(await send('GET http://api.anthropic.com@evil.test/')).toBe(400);
    expect(await send('GET http://evil.test:80@api.anthropic.com/')).toBe(400);
    expect(await send('GET http://api.anthropic.com.evil.test/')).toBe(403);
    expect(await send('GET http://127.1/')).toBe(403);
    expect(await send('GET https://api.anthropic.com/')).toBe(400); // no TLS origination
    // Origin-form with a Host header naming an allowed host: not a proxy request.
    expect(await send('GET /')).toBe(400);
    expect(decisions.every((d) => !d.allowed)).toBe(true);
  });

  it('CONNECT to a non-443 port is denied unless listed', async () => {
    const echo = await echoServer();
    const resolve = resolveMap({ 'allowed.test': '127.0.0.1' });
    const portless = await proxy({ allow: ['allowed.test'], resolve });
    const denied = await raw({ port: portless.p.port! }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\n\r\n`);
    expect(denied.status).toBe(403);
    expect(portless.decisions).toEqual([{ host: 'allowed.test', port: echo.port, allowed: false, method: 'CONNECT' }]);

    // A `host:port` rule allows exactly that port, not 443.
    const listed = await proxy({ allow: [`allowed.test:${echo.port}`], resolve });
    expect((await raw({ port: listed.p.port! }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\n\r\n`)).status).toBe(200);
    expect((await raw({ port: listed.p.port! }, 'CONNECT allowed.test:443 HTTP/1.1\r\n\r\n')).status).toBe(403);
  });

  it('a public name that resolves to a private or loopback address is refused, exact rule or not (DNS rebinding)', async () => {
    const echo = await echoServer();
    let upstreamConnections = 0;
    echo.server.on('connection', () => upstreamConnections++);
    const P = echo.port;
    const resolve = resolveMap({
      'site-example.com': '192.168.1.1',
      'api.site-example.com': '127.0.0.1',
      'b.site-example.com': '::ffff:10.0.0.7',
      'nas.site-example.com': '127.0.0.1',
      'lan.site-example.com': '10.0.0.5',
      localhost: '127.0.0.1',
      'dev.localhost': '127.0.0.1',
      'intranet.internal': '127.0.0.1',
      nas: '127.0.0.1',
    });
    const { p, decisions } = await proxy({
      allow: [
        'site-example.com:443', // the auto-added site origin: an exact rule the site's DNS controls
        `api.site-example.com:${P}`,
        `*.site-example.com:${P}`,
        `localhost:${P}`,
        `dev.localhost:${P}`,
        `intranet.internal:${P}`,
        `nas:${P}`,
        `127.0.0.1:${P}`,
        `10.0.0.5:${P}`,
      ],
      resolve,
    });
    const status = async (target: string): Promise<{ status: number; body: () => Promise<string> }> => {
      const r = await raw({ port: p.port! }, `CONNECT ${target} HTTP/1.1\r\n\r\n`);
      return { status: r.status, body: r.rest };
    };
    // Exact rules under a public registrable domain: refused, with the brief's body and no upstream connection.
    const origin = await status('site-example.com:443');
    expect(origin.status).toBe(403);
    expect(await origin.body()).toBe("uncage: site-example.com is not in this site's network allowlist");
    expect((await status(`b.site-example.com:${P}`)).status).toBe(403);
    expect(decisions.map((d) => d.allowed)).toEqual([false, false]);
    expect(upstreamConnections).toBe(0);
    // The resolved address itself is listed: allowed.
    expect((await status(`api.site-example.com:${P}`)).status).toBe(200);
    // Inherently local names: localhost, *.localhost, and names with no ICANN public suffix.
    expect((await status(`localhost:${P}`)).status).toBe(200);
    expect((await status(`dev.localhost:${P}`)).status).toBe(200);
    expect((await status(`intranet.internal:${P}`)).status).toBe(200);
    expect((await status(`nas:${P}`)).status).toBe(200);

    // A listed private IP (10.0.0.5) lets a public name resolving to it through (the decision; the
    // address is unroutable here, so the connection itself is not awaited).
    const s = connect(p.port!, '127.0.0.1');
    s.on('error', () => {});
    cleanups.push(() => void s.destroy());
    s.write(`CONNECT lan.site-example.com:${P} HTTP/1.1\r\n\r\n`);
    const deadline = Date.now() + 5000;
    while (!decisions.some((d) => d.host === 'lan.site-example.com')) {
      if (Date.now() > deadline) throw new Error('no decision');
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(decisions.find((d) => d.host === 'lan.site-example.com')?.allowed).toBe(true);
  });

  it('a chunked body on GET is forwarded with its framing (no request smuggling)', async () => {
    const received: string[] = [];
    const origin = createServer((s) => {
      s.on('error', () => {});
      s.on('data', (c: Buffer) => received.push(c.toString()));
    });
    await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => origin.close(() => r())));
    const port = (origin.address() as AddressInfo).port;
    const { p } = await proxy({ allow: [`allowed.test:${port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: evil.example\r\n\r\n';
    const s = connect(p.port!, '127.0.0.1');
    s.on('error', () => {});
    cleanups.push(() => void s.destroy());
    s.write(
      `GET http://allowed.test:${port}/ HTTP/1.1\r\nHost: allowed.test\r\nTransfer-Encoding: chunked\r\n\r\n` +
        `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`,
    );
    const deadline = Date.now() + 5000;
    while (!received.join('').includes('\r\n0\r\n\r\n')) {
      if (Date.now() > deadline) throw new Error(`upstream got ${JSON.stringify(received.join(''))}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    const got = received.join('');
    expect(got.toLowerCase()).toContain('transfer-encoding: chunked');
    // The smuggled bytes arrive only inside a chunk, never as a bare request line after the head.
    const head = got.slice(0, got.indexOf('\r\n\r\n') + 4);
    expect(got.slice(head.length).startsWith(`${smuggled.length.toString(16)}\r\n`)).toBe(true);
  });

  it('a request with both Content-Length and Transfer-Encoding is refused', async () => {
    const { p } = await proxy({ allow: ['allowed.test'], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    const r = await raw(
      { port: p.port! },
      'POST http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    );
    expect(r.status).toBe(400);
  });

  it('close() or a client disconnect during resolution opens no upstream connection', async () => {
    const origin = await httpOrigin();
    let upstreamConnections = 0;
    origin.server.on('connection', () => upstreamConnections++);
    const slow = async (): Promise<string> => {
      await new Promise((r) => setTimeout(r, 200));
      return '127.0.0.1';
    };
    // Client goes away while the name resolves.
    const a = await proxy({ allow: [`allowed.test:${origin.port}`], resolve: slow });
    const s = connect(a.p.port!, '127.0.0.1');
    s.on('error', () => {});
    s.write(`GET http://allowed.test:${origin.port}/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 50));
    s.destroy();
    // close() while the name resolves.
    const b = await startEgressProxy({ allow: [`allowed.test:${origin.port}`], resolve: slow });
    const t = connect(b.port!, '127.0.0.1');
    t.on('error', () => {});
    cleanups.push(() => void t.destroy());
    t.write(`GET http://allowed.test:${origin.port}/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 50));
    await b.close();
    await new Promise((r) => setTimeout(r, 400));
    expect(upstreamConnections).toBe(0);
  });

  it('classifies loopback, private, link-local and mapped addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:192.168.0.1', '64:ff9b::a00:1', '224.0.0.1'])
      expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:1.1.1.1']) expect(isBlockedAddress(ip), ip).toBe(false);
  });

  it('an unresolvable allowed host gets 502', async () => {
    const { p } = await proxy({ allow: ['allowed.test'], resolve: resolveMap({}) });
    expect((await raw({ port: p.port! }, 'CONNECT allowed.test:443 HTTP/1.1\r\n\r\n')).status).toBe(502);
  });

  it('a resolver that never answers gets 502 within the timeout (review A9)', async () => {
    const { p } = await proxy({ allow: ['allowed.test'], resolve: () => new Promise<string>(() => {}), resolveTimeoutMs: 200 });
    const t0 = performance.now();
    const r = await raw({ port: p.port! }, 'CONNECT allowed.test:443 HTTP/1.1\r\n\r\n');
    expect(r.status).toBe(502);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(150);
  });

  it(`at most ${PROXY_MAX_CONNECTIONS} connections at once: the next one is refused (review A9)`, async () => {
    const { p } = await proxy({ allow: [] });
    const open: Socket[] = [];
    const connectOne = () =>
      new Promise<Socket>((resolve) => {
        const s = connect(p.port!, '127.0.0.1', () => resolve(s));
        s.on('error', () => {});
        cleanups.push(() => void s.destroy());
      });
    for (let i = 0; i < PROXY_MAX_CONNECTIONS; i++) open.push(await connectOne());
    const extra = await connectOne();
    await closed(extra);
    expect(extra.destroyed).toBe(true);
    // The others were accepted and stay open: one still gets an answer.
    expect(open.every((s) => !s.destroyed)).toBe(true);
    const first = open[0]!;
    first.write('CONNECT denied.test:443 HTTP/1.1\r\n\r\n');
    expect(await readUntil(first, '403')).toContain('403');
  });

  it('an allowed target that refuses the connection gets 502', async () => {
    const echo = await echoServer();
    const port = echo.port;
    await new Promise<void>((r) => echo.server.close(() => r()));
    const { p } = await proxy({ allow: [`allowed.test:${port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    expect((await raw({ port: p.port! }, `CONNECT allowed.test:${port} HTTP/1.1\r\n\r\n`)).status).toBe(502);
  });

  it('close() ends open tunnels', async () => {
    const echo = await echoServer();
    const p = await startEgressProxy({ allow: [`allowed.test:${echo.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }) });
    const r = await raw({ port: p.port! }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\n\r\n`);
    expect(r.status).toBe(200);
    const echoed = readUntil(r.socket, 'x');
    r.socket.write('x');
    await echoed;
    await p.close();
    await closed(r.socket);
    expect(r.socket.destroyed).toBe(true);
  });

  it('idle tunnels are closed', async () => {
    const echo = await echoServer();
    const { p } = await proxy({ allow: [`allowed.test:${echo.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }), idleTimeoutMs: 150 });
    const r = await raw({ port: p.port! }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\n\r\n`);
    expect(r.status).toBe(200);
    await closed(r.socket);
  });

  it('oversized request headers are refused', async () => {
    const { p, decisions } = await proxy({ allow: ['allowed.test'], resolve: resolveMap({}) });
    const r = await raw({ port: p.port! }, `CONNECT allowed.test:443 HTTP/1.1\r\nX-Big: ${'a'.repeat(32 * 1024)}\r\n\r\n`);
    expect(r.status).toBe(431);
    expect(decisions).toEqual([]);
  });

  // A filesystem Unix socket and its mode: POSIX only (Windows listens on named pipes; review B4).
  it.skipIf(process.platform === 'win32')('listens on a unix socket', async () => {
    const echo = await echoServer();
    const dir = mkdtempSync(join(tmpdir(), 'uncage-proxy-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, 'proxy.sock');
    const { p } = await proxy({ allow: [`allowed.test:${echo.port}`], resolve: resolveMap({ 'allowed.test': '127.0.0.1' }), listen: { socketPath } });
    expect(p.socketPath).toBe(socketPath);
    expect(p.port).toBeNull();
    expect(statSync(socketPath).mode & 0o077).toBe(0);
    const r = await raw({ path: socketPath }, `CONNECT allowed.test:${echo.port} HTTP/1.1\r\n\r\n`);
    expect(r.status).toBe(200);
    const echoed = readUntil(r.socket, 'over-unix');
    r.socket.write('over-unix');
    expect(await echoed).toContain('over-unix');
  });

  it('refuses to listen anywhere but loopback', async () => {
    await expect(startEgressProxy({ allow: [], listen: { host: '0.0.0.0' as '127.0.0.1' } })).rejects.toThrow(/127\.0\.0\.1/);
  });
});
