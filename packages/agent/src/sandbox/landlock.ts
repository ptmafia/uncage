import { isAbsolute } from 'node:path';
import type { SpawnSpec } from '@uncage/protocol';
import type { SandboxPlan } from './plan.js';

/** The device files a Landlock run may use (anything else under `/dev` is denied). */
export const LANDLOCK_DEVICES = {
  readWrite: ['/dev/null', '/dev/zero'],
  readOnly: ['/dev/random', '/dev/urandom'],
} as const;

/** landrun splits every flag value on commas, so a path or name with one would grant something else. */
const plain = (s: string): string => {
  if (s.includes(',')) throw new Error(`a Landlock rule cannot hold a comma: ${JSON.stringify(s)}`);
  return s;
};

const absolute = (p: string): string => {
  if (!isAbsolute(p)) throw new Error(`a sandbox path must be absolute: ${JSON.stringify(p)}`);
  return plain(p);
};

const port = (p: number): string => {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`invalid sandbox port: ${p}`);
  return String(p);
};

/**
 * `sh` passes every variable of its environment to landrun by name (`--env NAME`, which copies the
 * value from landrun's own environment): landrun passes none by default, and the run's environment
 * is only final when the runtime adapter spawns (it adds its own variables). Values never reach
 * argv. Names come from `export -p`, parsed by `sh` itself (no program from the run's `PATH`); only
 * plain identifiers are passed. A multi-line value that mimics an `export X=` line can only add
 * the name of an unset variable.
 */
export const LANDRUN_ENV_SCRIPT = [
  'L=$1; shift; f=',
  'while IFS= read -r line; do',
  '  case $line in "export "*) n=${line#export }; n=${n%%=*};',
  "    case $n in ''|[0-9]*|*[!A-Za-z0-9_]*) ;; *) f=\"$f --env $n\";; esac;; esac",
  'done <<UNCAGE_ENV',
  '$(export -p)',
  'UNCAGE_ENV',
  'exec "$L" $f "$@"',
].join('\n');

/**
 * The `landrun` arguments of a plan, ending with `--` (the command follows):
 * - `--rox` each `readOnly` path (read and execute: toolchains and runtimes run from there) and
 *   `--rwx` each `readWrite` path, one path per flag; `/dev/null` and `/dev/zero` read-write,
 *   `/dev/random` and `/dev/urandom` read-only. Everything else is denied. Landlock cannot deny
 *   inside an allowed tree; `planSandbox` guarantees no read-only entry contains the home or a
 *   denied tree.
 * - `--connect-tcp <proxyPort>[,<loopback ports>]`: TCP connections to those port numbers only.
 *   Landlock limits by port, not host (ledger X37): any host on those ports is reachable. landrun
 *   0.1.17 sets no UDP rule (Landlock has none before ABI 10): UDP to any host is open. The
 *   confirmation says both.
 * - Never `--best-effort`: it would silently drop rules the kernel cannot enforce (pathname Unix
 *   sockets below ABI 9: the D-Bus session bus, docker.sock). landrun refuses to start instead, and
 *   `detectSandbox` picks `landlock` only where it starts (`LANDLOCK_PROBE`).
 */
export function landrunArgs(p: SandboxPlan): string[] {
  const ports = p.proxyPort !== null ? [p.proxyPort, ...p.allowLoopbackPorts].map(port) : [];
  return [
    ...[...p.readOnly, ...LANDLOCK_DEVICES.readOnly].map(absolute).flatMap((x) => ['--rox', x]),
    ...p.readWrite.map(absolute).flatMap((x) => ['--rwx', x]),
    ...LANDLOCK_DEVICES.readWrite.flatMap((x) => ['--rw', x]),
    ...(ports.length > 0 ? ['--connect-tcp', ports.join(',')] : []),
    '--',
  ];
}

/**
 * A `RunExec.wrap` that starts each backend under `landrun`, through `/bin/sh` for the environment
 * (`LANDRUN_ENV_SCRIPT`). `sh` and landrun exec in place, so the adapter holds the backend's pid.
 */
export function landrunWrap(p: SandboxPlan, o: { landrun: string }): (cmd: SpawnSpec) => SpawnSpec {
  const args = landrunArgs(p);
  if (!isAbsolute(o.landrun)) throw new Error(`landrun must be an absolute path: ${JSON.stringify(o.landrun)}`);
  return (cmd) => ({ file: '/bin/sh', args: ['-c', LANDRUN_ENV_SCRIPT, 'uncage-landrun', o.landrun, ...args, cmd.file, ...cmd.args] });
}
