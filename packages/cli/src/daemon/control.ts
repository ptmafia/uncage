import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { agentDir, silentLogger, type AgentLogger } from '@uncage/agent';
import { STOP_WAIT_MS } from '@uncage/protocol/node';
import { CliError, errorMessage } from '../output.js';

/**
 * The daemon's local control channel: newline-delimited JSON over a Unix socket
 * (`<home>/.uncage/agent.sock`, 0600 in the 0700 `.uncage` dir) or, on Windows, a named pipe
 * (`\\.\pipe\uncage-agent-<first 16 hex of sha256(home)>`). Every request carries the token of
 * `<home>/.uncage/control.token` (0600, a new one at each daemon start), so only processes that can
 * read the user's `~/.uncage` may drive the daemon (a pipe has no file mode of its own).
 *
 * Request `{id, token, op, args}` → `{id, ok: true, result}` or `{id, ok: false, error: {code, message}}`.
 *
 * The client authenticates the server before it sends the token (a pipe name another local user
 * created first must not receive it): its first request is `{id, op: 'hello', args: {nonce}}` (no
 * token; 32 random bytes, hex), answered with `{proof: hex HMAC-SHA256(token, nonce)}`; the client
 * checks the proof (constant time) and only then sends requests carrying the token.
 */

/** The handshake op: proves to the client that the server knows the token (no token needed). */
export const HELLO_OP = 'hello';

/** How long the client waits for the server's proof (ms). */
export const HELLO_TIMEOUT_MS = 5000;

/** How long the daemon may take to contact a site's hub while revoking or accepting (ms). */
export const HUB_CALL_TIMEOUT_MS = 15_000;

/** How long the client waits for the answer to a quick op (`status`, `reload`, …) (ms). */
export const CONTROL_CALL_TIMEOUT_MS = 15_000;

/**
 * How long the client waits for `revoke` / `accept` (ms): the site's runs must stop (each at most
 * `STOP_WAIT_MS`) and the daemon may call the hub (at most `HUB_CALL_TIMEOUT_MS`), plus a margin.
 */
export const CONTROL_CHANGE_TIMEOUT_MS = STOP_WAIT_MS + HUB_CALL_TIMEOUT_MS + 10_000;

/** The wait of each op whose answer may take longer than `CONTROL_CALL_TIMEOUT_MS`. */
const OP_TIMEOUT_MS: Record<string, number> = { revoke: CONTROL_CHANGE_TIMEOUT_MS, accept: CONTROL_CHANGE_TIMEOUT_MS };

/** The default wait for the answer to `op` (ms). */
export const controlOpTimeoutMs = (op: string): number => (Object.hasOwn(OP_TIMEOUT_MS, op) ? OP_TIMEOUT_MS[op]! : CONTROL_CALL_TIMEOUT_MS);

const NONCE = /^[0-9a-f]{32,128}$/;

/** The server's answer to a client's `hello` nonce: hex HMAC-SHA256 keyed with the token. */
export const helloProof = (token: string, nonce: string): string => createHmac('sha256', token).update(nonce, 'utf8').digest('hex');

/** Longest request or response line (bytes); a longer one closes the connection. */
export const MAX_LINE_BYTES = 1024 * 1024;

export const controlTokenFile = (home: string): string => join(agentDir(home), 'control.token');

/** The socket path (POSIX) or pipe name (Windows) of `home`'s daemon. */
export function controlSocketPath(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\uncage-agent-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`;
  return join(agentDir(home), 'agent.sock');
}

export type ControlRequest = { id: number | string; token: string; op: string; args?: Record<string, unknown> };
export type ControlResponse =
  | { id: number | string | null; ok: true; result: unknown }
  | { id: number | string | null; ok: false; error: { code: string; message: string } };

/** An op's handler; a rejection with a `code` is answered with that code (else `internal`). */
export type ControlHandler = (args: Record<string, unknown>) => Promise<unknown>;

export type ControlServer = {
  /** The socket path or pipe name. */
  path: string;
  /** Stops listening, closes every connection and removes the socket file. */
  close(): Promise<void>;
};

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();
const tokenMatches = (given: unknown, token: string): boolean => typeof given === 'string' && timingSafeEqual(digest(given), digest(token));

/** Splits a socket's data into lines; a line over `MAX_LINE_BYTES` destroys the socket. */
function onLines(socket: Socket, line: (text: string) => void): void {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const text = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (text.trim() !== '') line(text);
    }
    if (Buffer.byteLength(buf) > MAX_LINE_BYTES) socket.destroy();
  });
}

const send = (socket: Socket, r: ControlResponse): void => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(r)}\n`);
};

/** Writes `content` to `file` with mode 0600 (a fresh file renamed over the old one). */
async function writePrivate(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
  try {
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/**
 * Starts the control server of `home` (the caller holds the agent lock, so a socket file left
 * there is stale and replaced) with a new token.
 */
export async function startControlServer(o: {
  home: string;
  handlers: Record<string, ControlHandler>;
  logger?: AgentLogger;
  platform?: NodeJS.Platform;
}): Promise<ControlServer> {
  const logger = o.logger ?? silentLogger;
  const platform = o.platform ?? process.platform;
  const dir = agentDir(o.home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') await chmod(dir, 0o700);
  const token = randomBytes(32).toString('hex');
  await writePrivate(controlTokenFile(o.home), `${token}\n`);
  const path = controlSocketPath(o.home, platform);
  if (platform !== 'win32') {
    const st = await lstat(path).catch(() => null);
    if (st?.isSocket()) await rm(path, { force: true });
    else if (st) throw new CliError('control_path_taken', `${path} exists and is not a socket; move it away, then start the agent again.`);
  }

  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    onLines(socket, (text) => {
      let req: Partial<ControlRequest>;
      try {
        req = JSON.parse(text) as Partial<ControlRequest>;
      } catch {
        send(socket, { id: null, ok: false, error: { code: 'bad_request', message: 'not JSON' } });
        return;
      }
      const id = typeof req.id === 'number' || typeof req.id === 'string' ? req.id : null;
      if (req.op === HELLO_OP) {
        const nonce = (req.args as { nonce?: unknown } | undefined)?.nonce;
        if (typeof nonce !== 'string' || !NONCE.test(nonce)) {
          send(socket, { id, ok: false, error: { code: 'bad_request', message: 'hello needs a hex nonce of 16 to 64 bytes.' } });
          return;
        }
        send(socket, { id, ok: true, result: { proof: helloProof(token, nonce) } });
        return;
      }
      if (!tokenMatches(req.token, token)) {
        logger.warn('control request without the right token refused');
        send(socket, { id, ok: false, error: { code: 'unauthorized', message: 'The control token is missing or wrong.' } });
        socket.end();
        return;
      }
      const handler = typeof req.op === 'string' && Object.hasOwn(o.handlers, req.op) ? o.handlers[req.op] : undefined;
      if (!handler) {
        send(socket, { id, ok: false, error: { code: 'unknown_op', message: `Unknown control op ${JSON.stringify(req.op)}.` } });
        return;
      }
      const args = req.args !== null && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args : {};
      handler(args).then(
        (result) => send(socket, { id, ok: true, result: result ?? null }),
        (e: unknown) => {
          const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : 'internal';
          send(socket, { id, ok: false, error: { code, message: errorMessage(e) } });
        },
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (platform !== 'win32') await chmod(path, 0o600);
  let closing: Promise<void> | undefined;
  return {
    path,
    close: () =>
      (closing ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const s of sockets) s.destroy();
        await closed;
        if (platform !== 'win32') await rm(path, { force: true });
      })()),
  };
}

export type ControlClient = {
  /**
   * Sends `op` and resolves with its result; rejects with a `CliError` carrying the daemon's error
   * code, or `control_timeout` when no answer came within the op's wait (the connection is then closed).
   */
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): void;
};

export type ControlClientOptions = {
  platform?: NodeJS.Platform;
  /** How long to wait for the daemon's proof (default `HELLO_TIMEOUT_MS`). */
  helloTimeoutMs?: number;
  /** How long every call waits for its answer (default per op, `controlOpTimeoutMs`). */
  callTimeoutMs?: number;
};

/**
 * Connects to `home`'s daemon; null when none runs (no token, no socket, or nobody listening).
 * Something listening that sends no proof in time (or closes) → `CliError('control_silent')` (a hung
 * or stopped agent); one that answers with a wrong proof → `CliError('control_untrusted')`.
 */
export async function controlClient(home: string, o: ControlClientOptions = {}): Promise<ControlClient | null> {
  let token: string;
  try {
    token = (await readFile(controlTokenFile(home), 'utf8')).trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const path = controlSocketPath(home, o.platform);
  const socket = await new Promise<Socket | null>((resolve, reject) => {
    const s = connect(path);
    s.once('connect', () => {
      s.off('error', onError);
      resolve(s);
    });
    const onError = (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') resolve(null);
      else reject(new CliError('control_failed', `Could not reach the running agent at ${path}: ${e.message}`));
    };
    s.once('error', onError);
  });
  if (!socket) return null;
  let hello: { resolve(proof: unknown): void } | undefined;
  let seq = 0;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const failAll = (e: Error) => {
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  socket.on('error', () => undefined);
  socket.on('close', () => failAll(new CliError('daemon_gone', 'The running agent closed the connection before it answered.')));
  onLines(socket, (text) => {
    let r: ControlResponse;
    try {
      r = JSON.parse(text) as ControlResponse;
    } catch {
      return;
    }
    if (hello) {
      // Before the handshake the only expected line is the proof; anything else fails it.
      const h = hello;
      hello = undefined;
      h.resolve(r.id === 0 && r.ok ? (r.result as { proof?: unknown } | null)?.proof : undefined);
      return;
    }
    const waiting = typeof r.id === 'number' ? pending.get(r.id) : undefined;
    if (!waiting) {
      // An answer to no request (the token was refused before the id could be read): fail everything.
      if (!r.ok) failAll(new CliError(r.error.code, r.error.message));
      return;
    }
    pending.delete(r.id as number);
    if (r.ok) waiting.resolve(r.result);
    else waiting.reject(new CliError(r.error.code, r.error.message));
  });
  // Authenticate the server before the token leaves this process.
  const nonce = randomBytes(32).toString('hex');
  // `silent` when no line came before the wait ended or the socket closed.
  const silent = Symbol('silent');
  const proof = await new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => done(silent), o.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    const done = (p: unknown) => {
      clearTimeout(timer);
      socket.off('close', onClose);
      resolve(p);
    };
    const onClose = () => done(silent);
    socket.once('close', onClose);
    hello = { resolve: done };
    socket.write(`${JSON.stringify({ id: 0, op: HELLO_OP, args: { nonce } })}\n`);
  });
  hello = undefined;
  if (proof === silent) {
    socket.destroy();
    throw new CliError('control_silent', `The process listening at ${path} did not answer.`);
  }
  const expected = Buffer.from(helloProof(token, nonce), 'hex');
  const given = typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof) ? Buffer.from(proof, 'hex') : null;
  if (!given || !timingSafeEqual(given, expected)) {
    socket.destroy();
    throw new CliError(
      'control_untrusted',
      `The process listening at ${path} could not prove it is this computer's Uncage agent (it does not know the control token); nothing was sent to it. Stop whatever holds that name, then start the agent again.`,
    );
  }
  return {
    call(op, args = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        if (socket.destroyed) {
          reject(new CliError('daemon_gone', 'The connection to the running agent is closed.'));
          return;
        }
        const waitMs = o.callTimeoutMs ?? controlOpTimeoutMs(op);
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          reject(new CliError('control_timeout', `The running agent did not answer ${op} within ${Math.round(waitMs / 1000)} s.`));
          socket.destroy();
        }, waitMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        socket.write(`${JSON.stringify({ id, token, op, args } satisfies ControlRequest)}\n`);
      });
    },
    close: () => void socket.end(),
  };
}
