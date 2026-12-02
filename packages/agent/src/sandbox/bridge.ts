// The network bridge inside a bubblewrap sandbox. The run's network namespace has only loopback, so
// the bridge listens on 127.0.0.1 there and forwards each connection to a Unix socket the agent
// serves outside (the egress proxy, the site MCP server), then runs the command and passes its
// exit status on. It runs as its own process inside the sandbox (`bridge-main.ts`), so this module
// imports only Node built-ins and uses only erasable TypeScript (tests run it with type stripping).
import { spawn } from 'node:child_process';
import { connect, createServer, type ListenOptions, type Server, type Socket } from 'node:net';

/** One forwarded port: `127.0.0.1:<port>` on one side, the Unix socket `socket` on the other. */
export type BridgeForward = { port: number; socket: string };

/** The bridge's arguments: the proxy's forward first, then the loopback ones, then the command. */
export type BridgeArgs = { forwards: BridgeForward[]; command: string[] };

const validPort = (s: string): number => {
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < 1 || n > 65535) throw new Error(`invalid port: ${JSON.stringify(s)}`);
  return n;
};

/**
 * `<proxySocket> <innerPort> [<port>=<socket> ...] -- <command> [args...]` (what `bwrapArgs` emits).
 */
export function parseBridgeArgs(argv: readonly string[]): BridgeArgs {
  const sep = argv.indexOf('--');
  if (sep < 2 || sep === argv.length - 1) throw new Error('usage: bridge <socket> <port> [<port>=<socket> ...] -- <command> [args...]');
  const head = argv.slice(0, sep);
  const forwards: BridgeForward[] = [{ socket: head[0]!, port: validPort(head[1]!) }];
  for (const extra of head.slice(2)) {
    const eq = extra.indexOf('=');
    if (eq < 1) throw new Error(`invalid forward: ${JSON.stringify(extra)}`);
    forwards.push({ port: validPort(extra.slice(0, eq)), socket: extra.slice(eq + 1) });
  }
  if (new Set(forwards.map((f) => f.port)).size !== forwards.length) throw new Error('a port is forwarded twice');
  return { forwards, command: argv.slice(sep + 1) };
}

/**
 * Pipes `a` and `b` into each other. Both sides allow half-open connections: a side that finished
 * sending (`end`) only ends the other side's writing, so a request that half-closes still gets its
 * answer. An error on either side, or one side fully closed, ends both.
 */
function splice(a: Socket, b: Socket): void {
  const end = (): void => {
    a.destroy();
    b.destroy();
  };
  a.on('error', end).on('close', end);
  b.on('error', end).on('close', end);
  a.pipe(b);
  b.pipe(a);
}

function listen(server: Server, target: ListenOptions): Promise<Server> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(target, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

/** Listens on `127.0.0.1:<port>` and forwards every connection to the Unix socket `socket`. */
export function forwardTcpToUnix(port: number, socket: string): Promise<Server> {
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (client) => {
    const upstream = connect({ path: socket, allowHalfOpen: true });
    splice(client, upstream);
    client.resume();
  });
  return listen(server, { port, host: '127.0.0.1' });
}

/**
 * Listens on the Unix socket `socket` (mode 0600 via the caller's directory) and forwards every
 * connection to `127.0.0.1:<port>`: how the agent hands a loopback server (the site MCP server) to
 * a sandbox that has no route to the host's loopback.
 */
export function forwardUnixToTcp(socket: string, port: number): Promise<Server> {
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (client) => {
    const upstream = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    splice(client, upstream);
    client.resume();
  });
  return listen(server, { path: socket });
}

/** Signals the bridge passes on to the command (the agent stops a run with SIGTERM, then SIGKILL). */
const FORWARDED: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * The bridge process: starts the forwards, runs the command (same stdio, same environment) in its
 * own process group, passes SIGTERM/SIGINT/SIGHUP on to that group and keeps forwarding while it
 * shuts down, then ends the way the command ended (its exit code, or the same signal). The own
 * group means the agent's stop signal reaches the command once (from the bridge), not twice; under
 * bubblewrap nothing outlives the bridge anyway (the pid namespace ends with it). Exit 125: bad
 * arguments or a forward could not listen; 127: the command could not start.
 */
export async function bridgeCli(argv: readonly string[]): Promise<void> {
  let args: BridgeArgs;
  const servers: Server[] = [];
  try {
    args = parseBridgeArgs(argv);
    for (const f of args.forwards) servers.push(await forwardTcpToUnix(f.port, f.socket));
  } catch (e) {
    process.stderr.write(`uncage bridge: ${(e as Error).message}\n`);
    process.exit(125);
  }
  const [file, ...rest] = args.command;
  const child = spawn(file!, rest, { stdio: 'inherit', detached: true });
  const handlers = FORWARDED.map((sig) => {
    const h = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {
        /* the group is gone */
      }
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  child.on('error', (e) => {
    process.stderr.write(`uncage bridge: cannot run ${JSON.stringify(file)}: ${e.message}\n`);
    process.exit(127);
  });
  child.on('exit', (code, signal) => {
    for (const s of servers) s.close();
    for (const [sig, h] of handlers) process.off(sig, h);
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}
