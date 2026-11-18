import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SiteMcpEndpoint, SiteToolOutcome, ToolDescriptor } from '@uncage/protocol';
import pkg from '../../package.json' with { type: 'json' };
import { silentLogger, type AgentLogger } from '../logger.js';

/** The MCP protocol version this server speaks when the client asks for one it does not support. */
export const SITE_MCP_PROTOCOL_VERSION = '2025-06-18';
/** Client protocol versions echoed back on `initialize`. */
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
/** Largest request body. */
export const MAX_SITE_MCP_BODY_BYTES = 4 * 1024 * 1024;
/** How long a closing server lets in-flight responses drain before it drops their connections. */
const CLOSE_GRACE_MS = 1000;

type JsonRpcId = string | number;
type JsonRpcResponse = { jsonrpc: '2.0'; id: JsonRpcId | null } & ({ result: unknown } | { error: { code: number; message: string } });
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true };

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The descriptor's schema when it is a JSON object schema, else `{ type: 'object' }` (MCP requires one). */
function inputSchemaOf(t: ToolDescriptor): Record<string, unknown> {
  const s = t.inputSchema;
  return isObject(s) && s.type === 'object' ? s : { type: 'object' };
}

const toolError = (code: string, message: string): ToolResult => ({ content: [{ type: 'text', text: `${code}: ${message}` }], isError: true });

function toolResultOf(o: SiteToolOutcome): ToolResult {
  if (!o.ok) return toolError(o.error.code, o.error.message);
  let text: string;
  if (typeof o.result === 'string') text = o.result;
  else {
    try {
      text = JSON.stringify(o.result) ?? 'null';
    } catch {
      text = String(o.result);
    }
  }
  return { content: [{ type: 'text', text }] };
}

const RUN_ENDED = toolError('run_ended', 'the run has ended');

/**
 * Serve a run's site tools over MCP Streamable HTTP (JSON responses only, no SSE) on
 * `http://127.0.0.1:<port>/mcp`, for runtimes whose backend cannot host them in process
 * (`siteTools: 'mcp-http'`). Every request needs `Authorization: Bearer <token>` (compared in
 * constant time; else 401). `tools/call` goes through `o.call` (the host's `callSiteTool`: guard,
 * confirmation and audit). When `o.signal` aborts, in-flight calls answer `run_ended` and the
 * server closes.
 */
export async function startSiteMcpServer(o: {
  tools: ToolDescriptor[];
  call(name: string, input: unknown): Promise<SiteToolOutcome>;
  signal: AbortSignal;
  logger?: AgentLogger;
}): Promise<SiteMcpEndpoint & { close(): Promise<void> }> {
  const logger = o.logger ?? silentLogger;
  const token = randomBytes(32).toString('base64url');
  const expected = sha256(token);
  // The auth scheme is case-insensitive (RFC 9110 §11.1); the token is compared in constant time.
  const authorized = (req: IncomingMessage): boolean => {
    const m = /^bearer +(\S+)\s*$/i.exec(req.headers.authorization ?? '');
    return m !== null && timingSafeEqual(sha256(m[1]!), expected);
  };

  let ended = o.signal.aborted;
  const ending = new Promise<ToolResult>((resolve) => {
    if (ended) resolve(RUN_ENDED);
    else o.signal.addEventListener('abort', () => resolve(RUN_ENDED), { once: true });
  });

  async function callTool(params: unknown): Promise<ToolResult> {
    if (ended) return RUN_ENDED;
    const name = isObject(params) && typeof params.name === 'string' ? params.name : undefined;
    if (name === undefined) return toolError('invalid_request', 'tools/call needs a tool name');
    const input = isObject(params) && params.arguments !== undefined ? params.arguments : {};
    const outcome = o.call(name, input).then(toolResultOf, (e: unknown) => {
      if (ended) return RUN_ENDED;
      logger.warn('site MCP: tool call failed', { error: errMessage(e).slice(0, 256) });
      return toolError('internal', 'site tool call failed');
    });
    return Promise.race([outcome, ending]);
  }

  async function dispatch(msg: Record<string, unknown>): Promise<unknown> {
    const params = msg.params;
    switch (msg.method) {
      case 'initialize': {
        const asked = isObject(params) ? params.protocolVersion : undefined;
        return {
          protocolVersion: typeof asked === 'string' && SUPPORTED_VERSIONS.has(asked) ? asked : SITE_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'uncage-site', version: pkg.version },
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: o.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchemaOf(t) })) };
      case 'tools/call':
        return callTool(params);
      default:
        return undefined;
    }
  }

  const send = (res: ServerResponse, status: number, body?: JsonRpcResponse | { error: string }): void => {
    if (body === undefined) {
      res.writeHead(status).end();
      return;
    }
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }).end(text);
  };
  const rpcError = (id: JsonRpcId | null, code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/mcp') return send(res, 404, { error: 'not found' });
    if (!authorized(req)) {
      res.setHeader('www-authenticate', 'Bearer');
      return send(res, 401, { error: 'unauthorized' });
    }
    if (req.method !== 'POST') {
      // No SSE stream (GET) and no sessions (DELETE).
      res.setHeader('allow', 'POST');
      return send(res, 405, { error: 'method not allowed' });
    }
    const declared = Number(req.headers['content-length']);
    if (declared > MAX_SITE_MCP_BODY_BYTES) return send(res, 413, { error: 'request body too large' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_SITE_MCP_BODY_BYTES) {
        res.setHeader('connection', 'close');
        return send(res, 413, { error: 'request body too large' });
      }
      chunks.push(chunk);
    }
    let msg: unknown;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(res, 400, rpcError(null, -32700, 'parse error'));
    }
    if (!isObject(msg) || msg.jsonrpc !== '2.0') return send(res, 400, rpcError(null, -32600, 'invalid request'));
    const id = msg.id;
    if (typeof msg.method !== 'string') {
      // A response from the client (we never ask it anything) or garbage.
      return id !== undefined && ('result' in msg || 'error' in msg) ? send(res, 202) : send(res, 400, rpcError(null, -32600, 'invalid request'));
    }
    // Notifications (`notifications/initialized`, `notifications/cancelled`) are accepted and ignored.
    if (id === undefined) return send(res, 202);
    if (typeof id !== 'string' && typeof id !== 'number') return send(res, 400, rpcError(null, -32600, 'invalid request id'));
    const result = await dispatch(msg);
    if (result === undefined) return send(res, 200, rpcError(id, -32601, `method not found: ${msg.method.slice(0, 64)}`));
    send(res, 200, { jsonrpc: '2.0', id, result });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      logger.error('site MCP: request failed', { error: errMessage(e).slice(0, 256) });
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.destroy();
    });
  });
  server.on('clientError', (_e, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    ended = true;
    closing ??= new Promise<void>((resolve) => {
      // Let in-flight responses (run_ended) go out, then drop whatever connection is left.
      const force = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
      force.unref();
      server.close(() => {
        clearTimeout(force);
        resolve();
      });
      server.closeIdleConnections();
    });
    return closing;
  };
  if (o.signal.aborted) void close();
  else
    o.signal.addEventListener(
      'abort',
      () => {
        ended = true;
        // In-flight calls resolve with run_ended first (their `ending` listener was added earlier).
        setImmediate(() => void close());
      },
      { once: true },
    );

  return { name: 'site', url: `http://127.0.0.1:${port}/mcp`, token, close };
}
