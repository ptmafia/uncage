import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { RunExec, SpawnSpec } from '../runtime.js';
import { isCmdLine, systemTool } from './exe.js';

/** On abort: how long a backend gets after the interrupt (and SIGTERM) before SIGKILL. */
export const KILL_GRACE_MS = 3_000;
/** After a run's terminal event: how long a backend may linger before its tree is killed. */
export const LINGER_KILL_MS = 10_000;
/**
 * On abort: the longest anyone waits for a backend to be gone. Adapters interrupt, SIGTERM after
 * `KILL_GRACE_MS` and SIGKILL after another `KILL_GRACE_MS`, plus 1 s for the exit to arrive.
 */
export const STOP_WAIT_MS = 2 * KILL_GRACE_MS + 1_000;

/**
 * Starts a run's backend: `wrap(spec)` when a wrapper (the OS sandbox) is set, else `spec`, with
 * exactly `env` (never merged with `process.env`), no shell, no console window, and on POSIX in its
 * own process group so `killTree` reaches its children. A Windows `cmd.exe /d /s /c "<line>"` spec
 * (see `cmdLine`) is passed verbatim, so Node does not quote the already-quoted command line again.
 */
export function spawnRun(spec: SpawnSpec, o: { cwd: string; env: Record<string, string>; wrap: RunExec['wrap']; stdio?: 'pipe' }): ChildProcess {
  const cmd = o.wrap ? o.wrap(spec) : spec;
  return spawn(cmd.file, cmd.args, spawnRunOptions(cmd, o));
}

/** The `spawn` options `spawnRun` uses for `cmd` (exported for tests). */
export function spawnRunOptions(
  cmd: SpawnSpec,
  o: { cwd: string; env: Record<string, string>; stdio?: 'pipe' },
  platform: NodeJS.Platform = process.platform,
): SpawnOptions {
  return {
    cwd: o.cwd,
    env: o.env,
    stdio: o.stdio ?? 'pipe',
    windowsHide: true,
    detached: platform !== 'win32',
    shell: false,
    ...(platform === 'win32' && isCmdLine(cmd.file, cmd.args) && { windowsVerbatimArguments: true }),
  };
}

/** The OS calls `killTree` makes; replaced in tests to exercise the Windows path anywhere. */
export interface KillOps {
  platform: NodeJS.Platform;
  /** POSIX `process.kill(-pgid, signal)`; signal 0 probes whether the group still has members. Throws when it has none. */
  killGroup(pgid: number, signal: NodeJS.Signals | 0): void;
  /** Windows `taskkill /PID <pid> /T /F`. */
  taskkill(pid: number): void;
}

const defaultOps: KillOps = {
  platform: process.platform,
  killGroup: (pgid, signal) => process.kill(-pgid, signal),
  taskkill: (pid) => {
    spawn(systemTool('taskkill'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  },
};

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/**
 * `killTree` with injectable OS calls. Never signals a PID whose process is gone (a reused PID
 * would be an unrelated process): nothing is sent for a child that already exited, and the grace
 * timer is cleared on exit, except on POSIX while the leader's group still has members (a live
 * group keeps its id from being reused), so stragglers that ignore SIGTERM still get SIGKILL.
 */
export function killTreeWith(child: ChildProcess, graceMs: number, ops: KillOps): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || exited(child)) return Promise.resolve();
  const win = ops.platform === 'win32';
  const signal = (sig: 'SIGTERM' | 'SIGKILL'): void => {
    if (win) {
      // taskkill /T /F ends the whole tree at once.
      ops.taskkill(pid);
      return;
    }
    try {
      ops.killGroup(pid, sig);
    } catch {
      // No group (spawned without `detached`): signal the child itself.
      if (!exited(child)) child.kill(sig);
    }
  };
  const groupAlive = (): boolean => {
    try {
      ops.killGroup(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return new Promise<void>((resolve) => {
    let leaderGone = false;
    const timer = setTimeout(() => {
      if (!leaderGone) signal('SIGKILL');
      else if (!win && groupAlive()) {
        try {
          ops.killGroup(pid, 'SIGKILL');
        } catch {
          /* emptied meanwhile */
        }
      }
    }, graceMs);
    timer.unref();
    child.once('exit', () => {
      leaderGone = true;
      if (win || !groupAlive()) clearTimeout(timer);
      resolve();
    });
    signal('SIGTERM');
  });
}

/**
 * Ends `child` and everything in its process group: SIGTERM to the group (Windows:
 * `taskkill /T /F`), then SIGKILL after `graceMs`. Resolves when the child has exited; a child
 * that already exited is left alone.
 */
export function killTree(child: ChildProcess, graceMs: number): Promise<void> {
  return killTreeWith(child, graceMs, defaultOps);
}

const groupAliveWith = (ops: KillOps, pgid: number): boolean => {
  try {
    ops.killGroup(pgid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * `reapGroup` with injectable OS calls: after a group leader exited, what it left running in its
 * POSIX process group (a backgrounded shell command, a dev server, a bridge) gets SIGTERM, then
 * SIGKILL after `graceMs` if the group still has members. A live group keeps its id from being
 * reused, so nothing is sent once the group is empty. No-op on Windows, where `killTree`'s
 * `taskkill /T` ends the tree only while the leader runs.
 */
export function reapGroupWith(child: ChildProcess, graceMs: number, ops: KillOps): void {
  const pgid = child.pid;
  if (ops.platform === 'win32' || pgid === undefined || !groupAliveWith(ops, pgid)) return;
  try {
    ops.killGroup(pgid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (!groupAliveWith(ops, pgid)) return;
    try {
      ops.killGroup(pgid, 'SIGKILL');
    } catch {
      /* emptied meanwhile */
    }
  }, graceMs);
  timer.unref();
}

/** Reap what an exited group leader left in its process group (see `reapGroupWith`). */
export function reapGroup(child: ChildProcess, graceMs: number = KILL_GRACE_MS): void {
  reapGroupWith(child, graceMs, defaultOps);
}

/**
 * Kills `child`'s tree (`killTree`, grace `KILL_GRACE_MS`) after `ms` unless it exits first; the
 * timer never keeps the process alive. Once the child exited, by itself or killed, whatever it left
 * in its process group is reaped (`reapGroup`). A child that already exited is reaped at once.
 */
export function killTreeAfter(child: ChildProcess, ms: number): void {
  if (exited(child)) {
    reapGroup(child);
    return;
  }
  const timer = setTimeout(() => void killTree(child, KILL_GRACE_MS), ms);
  timer.unref();
  child.once('exit', () => {
    clearTimeout(timer);
    reapGroup(child);
  });
}

/** Resolves once `child` has exited, or after `ms` (never rejects; the timer never keeps the process alive). */
export function waitExit(child: ChildProcess, ms: number): Promise<void> {
  if (exited(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
