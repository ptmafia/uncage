import { isAbsolute } from 'node:path';
import type { SpawnSpec } from '@uncage/protocol';
import type { BridgeForward } from './bridge.js';
import { within, type SandboxPlan } from './plan.js';

export type BwrapOptions = {
  /** The `bwrap` executable (absolute path). */
  bwrap: string;
  /** The bridge entry (`dist/sandbox/bridge-main.js`), bound read-only at the same path. */
  bridgeMain: string;
  /** The Node that runs the bridge (inside a read-only plan dir). */
  node: string;
  /** The port the bridge serves the proxy on, inside the run's network namespace (`HTTPS_PROXY`). */
  innerPort: number;
  /** The run's working directory (its workspace). */
  cwd: string;
  /** One Unix socket per `plan.allowLoopbackPorts` entry, served by the agent (`forwardUnixToTcp`). */
  loopbackSockets?: BridgeForward[];
  /** System paths that are symlinks on this computer (merged /usr: `/bin` → `usr/bin`), recreated inside. */
  links?: { path: string; target: string }[];
};

/**
 * `sh` runs `bwrap` with SIGTERM, SIGINT and SIGHUP ignored (`SIG_IGN` survives `exec`). The agent
 * stops a run by signalling its process group: bwrap would die of SIGTERM and take the whole
 * namespace down with SIGKILL (`--die-with-parent`, ledger X38); ignoring it there lets the bridge,
 * which is in the same process group, pass SIGTERM to the runtime and end when it ends. SIGKILL
 * still ends everything. Node resets signal dispositions for the processes it spawns, so the
 * runtime gets SIGTERM's default (or its own handler).
 */
export const BWRAP_STOP_SCRIPT = 'trap "" TERM INT HUP; exec "$@"';

const absolute = (p: string): string => {
  if (!isAbsolute(p)) throw new Error(`a sandbox path must be absolute: ${JSON.stringify(p)}`);
  return p;
};

const port = (p: number): number => {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`invalid sandbox port: ${p}`);
  return p;
};

const depth = (p: string): number => p.split('/').filter(Boolean).length;

/**
 * The `bwrap` arguments of a plan, up to and including the bridge's `--` (the command follows):
 * - `--die-with-parent --unshare-all --cap-drop ALL`: new user, pid, net, ipc, uts and cgroup
 *   namespaces; the network namespace holds only loopback. No `--new-session` (ledger X38 asked
 *   for it): it would put the bridge in its own process group, out of reach of the agent's stop
 *   signal; `spawnRun` already starts every run with `setsid` and pipes, so the run has no
 *   controlling terminal to inject keystrokes into, and `--dev` gives it no host tty (gated test:
 *   `/dev/tty` gives ENXIO and TIOCSTI on every fd ENOTTY inside bwrap).
 * - Mounts, parents before children: the plan's `readOnly` (`--ro-bind`, except `/proc` and
 *   `/dev`, which are fresh) and `readWrite` (`--bind`), an empty `--tmpfs` over the home (nothing of
 *   it exists inside unless bound: default deny), `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`, the
 *   `links`, then the bridge entry, the proxy socket and each loopback socket read-only at their
 *   own paths. Nothing else of the computer exists inside.
 * - `--chdir <cwd>`; no `--setenv`: the run's environment passes through `spawnRun`.
 * - The command: `<node> <bridgeMain> <proxySocket> <innerPort> [<port>=<socket> ...] --`, or just
 *   `--` without a proxy (no network at all).
 */
export function bwrapArgs(p: SandboxPlan, o: BwrapOptions): string[] {
  const sockets = o.loopbackSockets ?? [];
  if (p.proxySocket !== null) {
    port(o.innerPort);
    for (const n of p.allowLoopbackPorts) {
      if (!sockets.some((s) => s.port === n)) throw new Error(`no socket for the loopback port ${n}`);
      if (n === o.innerPort) throw new Error(`the bridge's proxy port ${n} is also a loopback port`);
    }
  }
  const skipped = (x: string): boolean => within('/proc', x) || within('/dev', x);
  type Op = { at: string; args: string[] };
  const ops: Op[] = [
    ...p.readOnly.map(absolute).filter((x) => !skipped(x)).map((x) => ({ at: x, args: ['--ro-bind', x, x] })),
    ...p.readWrite.map(absolute).map((x) => ({ at: x, args: ['--bind', x, x] })),
    { at: absolute(p.home), args: ['--tmpfs', p.home] },
    { at: '/dev', args: ['--dev', '/dev'] },
    { at: '/proc', args: ['--proc', '/proc'] },
    { at: '/tmp', args: ['--tmpfs', '/tmp'] },
    ...(o.links ?? []).map((l) => ({ at: absolute(l.path), args: ['--symlink', l.target, l.path] })),
  ];
  // Parents first; at equal depth, an empty tmpfs before what is bound into it (stable otherwise).
  const order = (x: Op): number => depth(x.at) * 2 + (x.args[0] === '--tmpfs' ? 0 : 1);
  const sorted = ops.map((x, i) => ({ x, i })).sort((a, b) => order(a.x) - order(b.x) || a.i - b.i);
  const files = [o.bridgeMain, ...(p.proxySocket !== null ? [p.proxySocket, ...p.allowLoopbackPorts.map((n) => sockets.find((s) => s.port === n)!.socket)] : [])];
  const args = [
    '--die-with-parent',
    '--unshare-all',
    '--cap-drop',
    'ALL',
    ...sorted.flatMap(({ x }) => x.args),
    ...files.map(absolute).flatMap((f) => ['--ro-bind', f, f]),
    '--chdir',
    absolute(o.cwd),
    '--',
  ];
  if (p.proxySocket === null) return args;
  const forwards = p.allowLoopbackPorts.map((n) => `${port(n)}=${sockets.find((s) => s.port === n)!.socket}`);
  return [...args, absolute(o.node), absolute(o.bridgeMain), p.proxySocket, String(o.innerPort), ...forwards, '--'];
}

/**
 * A `RunExec.wrap` that starts each backend in bubblewrap behind the network bridge, through
 * `/bin/sh` so the outer `bwrap` ignores the stop signal (`BWRAP_STOP_SCRIPT`).
 */
export function bwrapWrap(p: SandboxPlan, o: BwrapOptions): (cmd: SpawnSpec) => SpawnSpec {
  const args = bwrapArgs(p, o);
  return (cmd) => ({ file: '/bin/sh', args: ['-c', BWRAP_STOP_SCRIPT, 'uncage-bwrap', absolute(o.bwrap), ...args, cmd.file, ...cmd.args] });
}
