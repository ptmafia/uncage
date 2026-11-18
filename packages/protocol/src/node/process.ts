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

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

function signalTree(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      // taskkill /T /F ends the whole tree at once; a failure (already gone) is fine.
      spawn(systemTool('taskkill'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } catch {
      /* already gone */
    }
    if (signal === 'SIGKILL' && !exited(child)) child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // No group (spawned without `detached`) or already gone: signal the child itself.
    if (!exited(child)) child.kill(signal);
  }
}

/**
 * Ends `child` and everything in its process group: SIGTERM (Windows: `taskkill /T /F`), then
 * SIGKILL to the group after `graceMs`. Resolves when the child has exited.
 */
export function killTree(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.pid === undefined) return Promise.resolve();
  if (exited(child)) {
    // The leader is gone; end anything left in its group.
    signalTree(child, 'SIGKILL');
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => signalTree(child, 'SIGKILL'), graceMs);
    timer.unref();
    child.once('exit', () => resolve());
    signalTree(child, 'SIGTERM');
  });
}
