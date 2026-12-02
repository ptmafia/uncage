import type { ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientCapabilities,
  type ClientConnection,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import type { RunExec, SpawnSpec } from '@uncage/protocol';
import { killTree, spawnRun } from '@uncage/protocol/node';
import pkg from '../package.json' with { type: 'json' };

/**
 * Uncage serves no `fs/*` or `terminal/*` to agents: they use their own tools on the workspace,
 * so Uncage never becomes an execution surface.
 */
export const CLIENT_CAPABILITIES: ClientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

export const CLIENT_INFO = { name: 'uncage', title: 'Uncage', version: pkg.version };

const STDERR_TAIL_BYTES = 4096;
/** After the agent exited, wait this long for its stdout to be read to the end before reporting the exit. */
const CLOSE_AFTER_EXIT_MS = 1_000;

export interface AcpExit {
  code: number | null;
  signal: string | null;
  /** The last 4 KiB of the agent's stderr. */
  stderrTail: string;
}

export interface AcpClientHandlers {
  onUpdate(n: SessionNotification): void;
  onPermission(req: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
}

/** One ACP agent process with the official SDK client connected over its stdio. */
export interface AcpAgentProcess {
  readonly child: ChildProcess;
  readonly conn: ClientConnection;
  /** Settles once the agent exited and its stdout was read (or could not be started). */
  readonly exited: Promise<AcpExit>;
  /** The spawn error (e.g. `ENOENT`), if the process could not be started. */
  spawnError(): Error | undefined;
  /** Closes the agent's stdin: a well-behaved agent then exits on its own. */
  end(): void;
  /** Ends the process tree: SIGTERM to its group (Windows: `taskkill /T /F`), SIGKILL after `graceMs`. */
  kill(graceMs: number): Promise<void>;
}

/** `initialize` answered with a protocol version this client does not speak. */
export class AcpProtocolError extends Error {
  constructor(readonly version: unknown) {
    super(`Unsupported ACP protocol version ${String(version)} (Uncage speaks protocol version ${PROTOCOL_VERSION}).`);
    this.name = 'AcpProtocolError';
  }
}

/** The agent process exited before it answered `initialize`. */
export class AcpExitError extends Error {
  constructor(readonly exit: AcpExit) {
    const tail = exit.stderrTail.trim();
    super(`The agent exited (${exit.signal ?? `code ${String(exit.code)}`}) before answering initialize${tail ? `: ${tail}` : ''}`);
    this.name = 'AcpExitError';
  }
}

/**
 * Starts an ACP agent with `spawnRun` (exactly `env`, cwd, no shell, `wrap` applied when set, its
 * own process group) and connects the SDK client over its stdio. Never throws: a spawn failure
 * settles `exited` and is reported by `spawnError()`.
 */
export function startAcpAgent(spec: SpawnSpec, o: { cwd: string; env: Record<string, string>; wrap: RunExec['wrap']; handlers: AcpClientHandlers }): AcpAgentProcess {
  const child = spawnRun(spec, { cwd: o.cwd, env: o.env, wrap: o.wrap });
  let stderrBuf = Buffer.alloc(0);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf = Buffer.concat([stderrBuf, chunk]);
    if (stderrBuf.length > STDERR_TAIL_BYTES) stderrBuf = stderrBuf.subarray(stderrBuf.length - STDERR_TAIL_BYTES);
  });
  const stderrTail = (): string => stderrBuf.toString('utf8');
  // EPIPE after the child died is reported through 'exit'.
  child.stdin?.on('error', () => undefined);

  let spawnError: Error | undefined;
  const exited = new Promise<AcpExit>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (code: number | null, signal: string | null): void => {
      clearTimeout(timer);
      resolve({ code, signal, stderrTail: stderrTail() });
    };
    // 'close' (not 'exit') so every stdout line is read before the exit is reported; a grandchild
    // holding the pipes cannot delay the report past CLOSE_AFTER_EXIT_MS.
    child.once('close', (code, signal) => done(code, signal));
    child.once('exit', (code, signal) => {
      timer = setTimeout(() => done(code, signal), CLOSE_AFTER_EXIT_MS);
      timer.unref();
    });
    child.on('error', (err) => {
      spawnError ??= err;
      if (child.pid === undefined) done(null, null);
    });
  });

  const app = client({ name: 'uncage' })
    .onNotification(methods.client.session.update, ({ params }) => o.handlers.onUpdate(params))
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => o.handlers.onPermission(params, signal));
  const conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>));
  void exited.then(() => conn.close());

  return {
    child,
    conn,
    exited,
    spawnError: () => spawnError,
    end: () => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    },
    kill: (graceMs) => killTree(child, graceMs),
  };
}

/**
 * `initialize` (client capabilities: no `fs`, no `terminal`) within `timeoutMs`. Rejects with the
 * spawn error (e.g. `ENOENT`), an `AcpExitError`, an `AcpProtocolError`, the agent's JSON-RPC
 * error, or a timeout.
 */
export async function initializeAgent(p: AcpAgentProcess, timeoutMs: number): Promise<InitializeResponse> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const sent: Promise<InitializeResponse> = p.conn.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: CLIENT_INFO,
    });
    const request = sent.catch(async (err: unknown): Promise<never> => {
      // The connection closes (stdout ended) just before the exit is reported: report the exit.
      let wait: NodeJS.Timeout | undefined;
      const exit = await Promise.race([p.exited, new Promise<null>((r) => (wait = setTimeout(() => r(null), CLOSE_AFTER_EXIT_MS + 500)))]);
      clearTimeout(wait);
      throw exit ? (p.spawnError() ?? new AcpExitError(exit)) : err;
    });
    request.catch(() => undefined);
    const init = await Promise.race([
      request,
      p.exited.then((exit): never => {
        throw p.spawnError() ?? new AcpExitError(exit);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The agent did not answer initialize within ${timeoutMs} ms.`)), timeoutMs);
      }),
    ]);
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new AcpProtocolError(init.protocolVersion);
    return init;
  } catch (err) {
    throw p.spawnError() ?? err;
  } finally {
    clearTimeout(timer);
  }
}
