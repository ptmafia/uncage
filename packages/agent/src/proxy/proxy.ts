import { chmod } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { BlockList, connect, isIP, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { parse as parseDomain } from 'tldts';
import { hostAllowed, splitAuthority } from '../trust/hosts.js';

/** One allow/deny decision, reported once per proxied request or tunnel. */
export interface EgressDecision {
  /** The target host as the client named it (lowercased; IPv6 bracketed). */
  host: string;
  port: number;
  allowed: boolean;
  /** `CONNECT` for a tunnel, else the plain-HTTP method. */
  method: string;
}

export interface EgressProxyOptions {
  /** The run's effective allowlist (`effectiveAllow`, ledger X3/X4 syntax). */
  allow: readonly string[];
  onDecision?: (d: EgressDecision) => void;
  /** Where to listen: TCP on 127.0.0.1 (default, random port) or a Unix socket (mode 0600). */
  listen?: { host: '127.0.0.1'; port?: number } | { socketPath: string };
  /** Name → one IP address. Defaults to the system resolver (the sandbox has no DNS). */
  resolve?: (host: string) => Promise<string>;
  /** Close a tunnel or connection idle this long (ms). Default 10 minutes. */
  idleTimeoutMs?: number;
  /** A name not resolved within this long gets `502` (ms). Default `PROXY_RESOLVE_TIMEOUT_MS`. */
  resolveTimeoutMs?: number;
  /** Connections open at once; more are refused (review A9). Default `PROXY_MAX_CONNECTIONS`. */
  maxConnections?: number;
}

export interface EgressProxy {
  /** `http://127.0.0.1:<port>`, or `unix:<path>` when listening on a Unix socket. */
  url: string;
  port: number | null;
  socketPath: string | null;
  /** Stop listening and end every open tunnel and connection. */
  close(): Promise<void>;
}

/** Request head cap (bytes); a larger head gets `431`. */
export const PROXY_MAX_HEADER_BYTES = 16 * 1024;
/** How long a client may take to send a request head (ms). */
const HEADERS_TIMEOUT_MS = 10_000;
/** Longest a name lookup may take before the request gets `502` (review A9). */
export const PROXY_RESOLVE_TIMEOUT_MS = 5000;
/** Most connections a run's proxy keeps open at once; more are refused (review A9). */
export const PROXY_MAX_CONNECTIONS = 256;
const DEFAULT_IDLE_MS = 600_000;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** IPv4 ranges a public name must not resolve into: this host, loopback, private, CGNAT, link-local, multicast, reserved. */
const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED = (() => {
  const b = new BlockList();
  for (const [addr, prefix] of V4_BLOCKED) {
    b.addSubnet(addr, prefix, 'ipv4');
    // The same ranges reached through IPv4-mapped and well-known NAT64 IPv6 forms.
    b.addSubnet(`::ffff:${addr}`, 96 + prefix, 'ipv6');
    b.addSubnet(`64:ff9b::${addr}`, 96 + prefix, 'ipv6');
  }
  b.addSubnet('::', 96, 'ipv6'); // unspecified, loopback, deprecated IPv4-compatible
  b.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use NAT64
  b.addSubnet('fc00::', 7, 'ipv6'); // unique local
  b.addSubnet('fe80::', 10, 'ipv6'); // link-local
  b.addSubnet('fec0::', 10, 'ipv6'); // deprecated site-local
  b.addSubnet('ff00::', 8, 'ipv6'); // multicast
  return b;
})();

/** Whether `ip` is a loopback, private, link-local, multicast or otherwise non-public address. */
export function isBlockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return BLOCKED.check(ip, 'ipv4');
  if (v === 6) return BLOCKED.check(ip, 'ipv6');
  return true;
}

/**
 * Whether a name is inherently local, so it may resolve to a loopback or private address: `localhost`,
 * `*.localhost`, `*.home.arpa`, and any name without an ICANN public suffix (single-label, `.internal`,
 * `.lan`, `.local`, `.corp`, `.test`). A name under a public registrable domain is controlled by
 * whoever owns that domain's DNS, so it must resolve to public addresses.
 */
export function isLocalName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'home.arpa' || h.endsWith('.home.arpa')) return true;
  return parseDomain(h, { allowPrivateDomains: false }).isIcann !== true;
}

const defaultResolve = async (host: string): Promise<string> => (await lookup(host, { verbatim: true })).address;

const denyBody = (host: string): string => `uncage: ${host} is not in this site's network allowlist`;

type Target = { host: string; bare: string; port: number };
type Resolved = { ok: true; ip: string } | { ok: false; status: number; body: string };

/** Absolute-form `http://authority[/path]` → target and origin-form path; null when malformed. */
function parseAbsolute(url: string): { target: Target; authority: string; path: string } | null {
  const m = /^http:\/\/([^/?#]*)([/?][^#]*)?$/i.exec(url);
  if (!m) return null;
  const split = splitAuthority(m[1]!);
  if (!split || split.host.length === 0) return null;
  const path = m[2] === undefined ? '/' : m[2].startsWith('?') ? `/${m[2]}` : m[2];
  return { target: toTarget(split.host, split.port ?? 80), authority: m[1]!.toLowerCase(), path };
}

function toTarget(host: string, port: number): Target {
  return { host, bare: host.startsWith('[') ? host.slice(1, -1) : host, port };
}

/**
 * Start the allowlisting egress proxy every sandboxed run reaches the network through. It speaks
 * `CONNECT host:port` (a byte tunnel, no TLS interception) and absolute-form plain HTTP
 * (`GET http://host/…`, hop-by-hop headers stripped, `Host` rewritten to the URL authority). A target
 * is allowed by `hostAllowed(host, allow, port)`: portless rules allow 443 and 80, `host:port` rules
 * exactly their port, IP literals only when listed exactly (ledger X3). Names are resolved here, in the
 * agent. A name that resolves to a loopback, private or link-local address is refused unless the
 * name is inherently local (`isLocalName`) or the address itself is listed; an exact rule does not
 * exempt a public name, since the site controls its DNS (DNS rebinding into the user's LAN).
 * Denied → `403`, malformed or ambiguous framing → `400`, resolve or connect failure → `502`.
 *
 * It listens only on 127.0.0.1 or a Unix socket, never on another interface.
 */
export async function startEgressProxy(o: EgressProxyOptions): Promise<EgressProxy> {
  const listen = o.listen ?? { host: '127.0.0.1' as const };
  if (!('socketPath' in listen) && listen.host !== '127.0.0.1') {
    throw new Error('the egress proxy listens only on 127.0.0.1 or a Unix socket');
  }
  const allow = [...o.allow];
  const lookupName = o.resolve ?? defaultResolve;
  const resolveMs = o.resolveTimeoutMs ?? PROXY_RESOLVE_TIMEOUT_MS;
  /** `lookupName`, rejecting after `resolveMs` (a resolver that never answers holds nothing open). */
  const resolve = (host: string): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      lookupName(host),
      new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error('resolve timed out')), resolveMs))),
    ]).finally(() => clearTimeout(timer));
  };
  const idleMs = o.idleTimeoutMs ?? DEFAULT_IDLE_MS;
  const sockets = new Set<Duplex>();
  let closed = false;
  const track = (s: Duplex): void => {
    if (closed) return void s.destroy();
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  };

  const report = (d: EgressDecision): void => {
    try {
      o.onDecision?.(d);
    } catch {
      /* a reporting failure never changes the decision */
    }
  };

  /** Decide and resolve a target: the allowlist, then where the name points. */
  const decide = async (t: Target, method: string): Promise<Resolved> => {
    if (!hostAllowed(t.host, allow, t.port)) {
      report({ host: t.host, port: t.port, allowed: false, method });
      return { ok: false, status: 403, body: denyBody(t.host) };
    }
    if (isIP(t.bare)) {
      report({ host: t.host, port: t.port, allowed: true, method });
      return { ok: true, ip: t.bare };
    }
    let ip: string;
    try {
      ip = await resolve(t.bare);
    } catch {
      return { ok: false, status: 502, body: `uncage: could not resolve ${t.host}` };
    }
    if (!isIP(ip)) return { ok: false, status: 502, body: `uncage: could not resolve ${t.host}` };
    if (isBlockedAddress(ip) && !isLocalName(t.bare) && !hostAllowed(ip, allow, t.port)) {
      report({ host: t.host, port: t.port, allowed: false, method });
      return { ok: false, status: 403, body: denyBody(t.host) };
    }
    report({ host: t.host, port: t.port, allowed: true, method });
    return { ok: true, ip };
  };

  const rawReply = (socket: Duplex, status: number, reason: string, body: string): void => {
    const b = Buffer.from(body);
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${b.length}\r\nconnection: close\r\n\r\n${body}`,
    );
  };
  const REASON: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 502: 'Bad Gateway' };

  const onConnect = async (req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> => {
    track(client);
    client.on('error', () => client.destroy());
    const split = splitAuthority(req.url ?? '');
    if (!split || split.port === undefined || split.host.length === 0) {
      return rawReply(client, 400, REASON[400]!, 'uncage: CONNECT needs host:port');
    }
    const t = toTarget(split.host, split.port);
    const r = await decide(t, 'CONNECT');
    if (closed || client.destroyed) return void client.destroy();
    if (!r.ok) return rawReply(client, r.status, REASON[r.status]!, r.body);
    const upstream = connect({ host: r.ip, port: t.port });
    track(upstream);
    const idle = (): void => {
      upstream.destroy();
      client.destroy();
    };
    upstream.setTimeout(idleMs, idle);
    if ('setTimeout' in client) (client as Socket).setTimeout(idleMs, idle);
    let established = false;
    upstream.once('connect', () => {
      established = true;
      if (client.destroyed) return void upstream.destroy();
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!client.destroyed && !established) rawReply(client, 502, REASON[502]!, `uncage: could not connect to ${t.host}`);
      else client.destroy();
    });
    upstream.once('close', () => client.destroy());
    client.once('close', () => upstream.destroy());
  };

  const reply = (res: ServerResponse, status: number, body: string): void => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' });
    res.end(body);
  };

  const onRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsed = parseAbsolute(req.url ?? '');
    if (!parsed) return reply(res, 400, 'uncage: the proxy takes absolute-form http:// requests and CONNECT');
    const method = req.method ?? 'GET';
    // Node refuses Content-Length together with Transfer-Encoding; refuse it here too, never guess.
    const chunked = req.headers['transfer-encoding'] !== undefined;
    if (chunked && req.headers['content-length'] !== undefined) return reply(res, 400, 'uncage: ambiguous request framing');
    const r = await decide(parsed.target, method);
    if (closed || req.destroyed || res.destroyed || res.socket?.destroyed !== false) return void res.destroy();
    if (!r.ok) return reply(res, r.status, r.body);
    const headers: string[] = [];
    const connectionListed = new Set(
      String(req.headers.connection ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || connectionListed.has(lower) || lower === 'host') continue;
      headers.push(name, req.rawHeaders[i + 1]!);
    }
    headers.push('Host', parsed.authority);
    // Transfer-Encoding is hop-by-hop, but a chunked body must stay framed on the next hop whatever the
    // method (Node does not chunk GET/HEAD/DELETE/OPTIONS bodies by default): otherwise the body's bytes
    // would reach the upstream as a second, smuggled request.
    if (chunked) headers.push('Transfer-Encoding', 'chunked');
    const up = httpRequest({ host: r.ip, port: parsed.target.port, method, path: parsed.path, headers, setHost: false, agent: false });
    up.setTimeout(idleMs, () => up.destroy());
    up.on('socket', (s) => track(s));
    up.on('response', (ures) => {
      const out: string[] = [];
      const listed = new Set(
        String(ures.headers.connection ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        const lower = ures.rawHeaders[i]!.toLowerCase();
        if (HOP_BY_HOP.has(lower) || listed.has(lower)) continue;
        out.push(ures.rawHeaders[i]!, ures.rawHeaders[i + 1]!);
      }
      res.writeHead(ures.statusCode ?? 502, ures.statusMessage, out);
      ures.pipe(res);
      ures.on('error', () => res.destroy());
    });
    up.on('error', () => reply(res, 502, `uncage: could not reach ${parsed.target.host}`));
    req.pipe(up);
    res.once('close', () => up.destroy());
  };

  const server = createServer({ maxHeaderSize: PROXY_MAX_HEADER_BYTES, requestTimeout: 0, headersTimeout: HEADERS_TIMEOUT_MS });
  server.timeout = idleMs;
  server.maxConnections = o.maxConnections ?? PROXY_MAX_CONNECTIONS;
  server.on('connection', (s: Socket) => track(s));
  // Nothing a client sends may throw out of a listener (that would end the agent).
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    onRequest(req, res).catch(() => reply(res, 502, 'uncage: proxy error'));
  });
  server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    onConnect(req, socket, head).catch(() => socket.destroy());
  });

  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    if ('socketPath' in listen) server.listen(listen.socketPath, () => ok());
    else server.listen(listen.port ?? 0, '127.0.0.1', () => ok());
  });
  server.on('error', () => {});

  let port: number | null = null;
  let socketPath: string | null = null;
  if ('socketPath' in listen) {
    socketPath = listen.socketPath;
    await chmod(socketPath, 0o600);
  } else {
    port = (server.address() as AddressInfo).port;
  }

  let closing: Promise<void> | null = null;
  return {
    url: socketPath !== null ? `unix:${socketPath}` : `http://127.0.0.1:${port}`,
    port,
    socketPath,
    close: () =>
      (closing ??= new Promise<void>((done) => {
        closed = true;
        server.close(() => done());
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
      })),
  };
}
