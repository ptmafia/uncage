import { spawn as nodeSpawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Where the Windows service's launcher writes: the agent's output (`<home>/.uncage/logs/agent.log`,
 * like launchd's log on macOS) and its own pid (`<home>/.uncage/service/launcher.pid`, so stopping
 * the task can end the launcher and its agent together).
 */
export function serviceLauncherFiles(home: string): { logFile: string; pidFile: string } {
  return { logFile: join(home, '.uncage', 'logs', 'agent.log'), pidFile: join(home, '.uncage', 'service', 'launcher.pid') };
}

export type LauncherOptions = {
  execPath: string;
  /** The child's arguments (after `execPath`). */
  args: string[];
  /** The child's whole environment (the minimal one, with the marker). */
  env: Record<string, string>;
  /**
   * Under the Windows service: the child's output goes to `logFile`, the launcher's pid to
   * `pidFile`, and a child that exits non-zero is started again after `restartDelayMs` (default
   * 10 s, like launchd's throttle), until a signal stops the launcher.
   */
  service?: { logFile: string; pidFile: string; restartDelayMs?: number };
  spawn?: typeof nodeSpawn;
  /** Forwarded to the child (default SIGINT, SIGTERM, SIGBREAK). */
  signals?: NodeJS.Signals[];
};

const codeOf = (code: number | null, signal: NodeJS.Signals | null): number =>
  code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);

/**
 * Windows has no `process.execve` (D-17's in-place re-exec): the agent runs as a child of this
 * process with only `o.env`, its stdio inherited (or the service log), signals forwarded. Resolves
 * with the child's exit code (a signal: 128 + its number). The caller has read no secrets before
 * calling, so this waiting process holds none.
 */
export async function runLauncher(o: LauncherOptions): Promise<number> {
  const spawn = o.spawn ?? nodeSpawn;
  const svc = o.service;
  let stopping = false;
  let current: ReturnType<typeof nodeSpawn> | undefined;
  let wake: (() => void) | undefined;
  const onSignal = (sig: NodeJS.Signals) => {
    stopping = true;
    wake?.();
    try {
      current?.kill(sig);
    } catch {
      // already gone
    }
  };
  const signals = o.signals ?? (['SIGINT', 'SIGTERM', 'SIGBREAK'] as NodeJS.Signals[]);
  for (const s of signals) process.on(s, onSignal);
  const note = (line: string) => {
    if (svc) appendFileSync(svc.logFile, `${new Date().toISOString()} launcher: ${line}\n`, { mode: 0o600 });
  };
  if (svc) {
    mkdirSync(dirname(svc.logFile), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(svc.pidFile), { recursive: true, mode: 0o700 });
    writeFileSync(svc.pidFile, String(process.pid), { mode: 0o600 });
  }
  try {
    for (;;) {
      const fd = svc ? openSync(svc.logFile, 'a', 0o600) : undefined;
      let code: number;
      try {
        const child = spawn(o.execPath, o.args, { env: o.env, stdio: fd !== undefined ? ['ignore', fd, fd] : 'inherit', windowsHide: true });
        current = child;
        code = await new Promise<number>((resolve) => {
          child.once('error', (e) => {
            note(`could not start the agent: ${e.message}`);
            resolve(1);
          });
          child.once('exit', (c, s) => resolve(codeOf(c, s)));
        });
      } finally {
        if (fd !== undefined) closeSync(fd);
        current = undefined;
      }
      if (!svc || stopping || code === 0) return code;
      const delay = svc.restartDelayMs ?? 10_000;
      note(`the agent exited with code ${code}; starting it again in ${Math.round(delay / 1000)} s`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delay);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = undefined;
      if (stopping) return code;
    }
  } finally {
    for (const s of signals) process.off(s, onSignal);
    if (svc) rmSync(svc.pidFile, { force: true });
  }
}
