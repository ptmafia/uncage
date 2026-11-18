import { spawn, type ChildProcess } from 'node:child_process';
import type { RunExec, SpawnSpec } from '../runtime.js';
import { systemTool } from './exe.js';

/**
 * Starts a run's backend: `wrap(spec)` when a wrapper (the OS sandbox) is set, else `spec`, with
 * exactly `env` (never merged with `process.env`), no shell, no console window, and on POSIX in its
 * own process group so `killTree` reaches its children.
 */
export function spawnRun(spec: SpawnSpec, o: { cwd: string; env: Record<string, string>; wrap: RunExec['wrap']; stdio?: 'pipe' }): ChildProcess {
  const cmd = o.wrap ? o.wrap(spec) : spec;
  return spawn(cmd.file, cmd.args, {
    cwd: o.cwd,
    env: o.env,
    stdio: o.stdio ?? 'pipe',
    windowsHide: true,
    detached: process.platform !== 'win32',
    shell: false,
  });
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
