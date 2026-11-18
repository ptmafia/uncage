import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpawnSpec } from '../runtime.js';
import { KILL_GRACE_MS, STOP_WAIT_MS, killTree, killTreeAfter, spawnRun } from './index.js';
import { killTreeWith, reapGroupWith, spawnRunOptions, type KillOps } from './process.js';

const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'uncage-proc-')));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exit = (c: ReturnType<typeof spawnRun>): Promise<number | null> => new Promise((r) => c.once('exit', (code) => r(code)));

describe('spawnRun', () => {
  it('spawnRun passes env verbatim and applies wrap', async () => {
    const dir = tmp();
    const recorder = join(dir, 'recorder.cjs');
    const out = join(dir, 'out.json');
    // The wrapper records that it ran, then runs the wrapped command.
    writeFileSync(
      recorder,
      `const { spawnSync } = require('node:child_process');
require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ wrapped: process.argv.slice(2), cwd: process.cwd() }));
const r = spawnSync(process.argv[2], process.argv.slice(3), { stdio: 'inherit' });
process.exit(r.status ?? 1);`,
    );
    const spec: SpawnSpec = { file: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'] };
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', X: '1' };
    const child = spawnRun(spec, { cwd: dir, env, wrap: (c) => ({ file: process.execPath, args: [recorder, c.file, ...c.args] }) });
    let stdout = '';
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
    expect(await exit(child)).toBe(0);
    // macOS CoreFoundation adds __CF_USER_TEXT_ENCODING to every process it starts; nothing else may appear.
    const seen = Object.fromEntries(Object.entries(JSON.parse(stdout) as Record<string, string>).filter(([k]) => k !== '__CF_USER_TEXT_ENCODING'));
    expect(seen).toEqual(env);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ wrapped: [spec.file, ...spec.args], cwd: dir });
  });

  it('spawns the spec itself without a wrap', async () => {
    const child = spawnRun({ file: process.execPath, args: ['-e', 'process.stdout.write(process.env.X ?? "-")'] }, { cwd: tmp(), env: { X: 'y' }, wrap: null });
    let stdout = '';
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
    expect(await exit(child)).toBe(0);
    expect(stdout).toBe('y');
  });
});

describe.skipIf(process.platform === 'win32')('killTree (POSIX)', () => {
  it('killTree ends a child and its grandchild', async () => {
    const child = spawnRun({ file: '/bin/sh', args: ['-c', 'sleep 60 & echo $!; wait'] }, { cwd: tmp(), env: { PATH: '/usr/bin:/bin' }, wrap: null });
    const grandchild = await new Promise<number>((resolve) => child.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
    expect(alive(grandchild)).toBe(true);
    const started = Date.now();
    await killTree(child, 1000);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 4000 - (Date.now() - started), interval: 50 });
  }, 10_000);

  it('SIGKILLs the group after the grace period when SIGTERM is ignored', async () => {
    const child = spawnRun({ file: '/bin/sh', args: ['-c', "trap '' TERM; sleep 60 & echo $!; while :; do wait; done"] }, { cwd: tmp(), env: { PATH: '/usr/bin:/bin' }, wrap: null });
    const grandchild = await new Promise<number>((resolve) => child.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
    const started = Date.now();
    await killTree(child, 300);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(child.signalCode).toBe('SIGKILL');
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 2000, interval: 50 });
  }, 10_000);

  it('killTreeAfter reaps what a leader that exited by itself left in its group', async () => {
    // The leader backgrounds a grandchild in its own group and exits at once.
    const child = spawnRun({ file: '/bin/sh', args: ['-c', 'sleep 60 & echo $!'] }, { cwd: tmp(), env: { PATH: '/usr/bin:/bin' }, wrap: null });
    const grandchild = await new Promise<number>((resolve) => child.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
    killTreeAfter(child, 60_000);
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5000, interval: 50 });
    expect(child.exitCode).toBe(0);
  }, 10_000);

  it('killTreeAfter on an already-exited leader reaps its group at once', async () => {
    const child = spawnRun({ file: '/bin/sh', args: ['-c', 'sleep 60 & echo $!'] }, { cwd: tmp(), env: { PATH: '/usr/bin:/bin' }, wrap: null });
    const grandchild = await new Promise<number>((resolve) => child.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
    await new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
    expect(alive(grandchild)).toBe(true);
    killTreeAfter(child, 60_000);
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5000, interval: 50 });
  }, 10_000);

  it('resolves at once for a child that already exited', async () => {
    const child = spawnRun({ file: '/bin/sh', args: ['-c', 'exit 0'] }, { cwd: tmp(), env: {}, wrap: null });
    await exit(child);
    await expect(killTree(child, 1000)).resolves.toBeUndefined();
  });
});

/** A child stand-in: `exit()` marks it gone and emits `exit`. */
function fakeChild(pid = 4242): ChildProcess & { exit(): void } {
  const c = new EventEmitter() as ChildProcess & { exit(): void };
  Object.assign(c, { pid, exitCode: null, signalCode: null, kill: vi.fn(() => true) });
  c.exit = () => {
    Object.assign(c, { exitCode: 0 });
    c.emit('exit', 0, null);
  };
  return c;
}

describe('killTree never signals a gone PID', () => {
  afterEach(() => vi.useRealTimers());

  it('win32: an already-exited child gets no taskkill', async () => {
    const taskkill = vi.fn();
    const child = fakeChild();
    child.exit();
    await killTreeWith(child, 1000, { platform: 'win32', killGroup: vi.fn(), taskkill });
    expect(taskkill).not.toHaveBeenCalled();
  });

  it('win32: one taskkill; the grace timer issues none after the exit', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const taskkill = vi.fn(() => child.exit());
    await killTreeWith(child, 1000, { platform: 'win32', killGroup: vi.fn(), taskkill });
    await vi.advanceTimersByTimeAsync(5000);
    expect(taskkill).toHaveBeenCalledTimes(1);
  });

  it('win32: a child still alive at the grace period gets a second taskkill', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    const taskkill = vi.fn();
    const done = killTreeWith(child, 1000, { platform: 'win32', killGroup: vi.fn(), taskkill });
    await vi.advanceTimersByTimeAsync(1000);
    expect(taskkill).toHaveBeenCalledTimes(2);
    child.exit();
    await done;
  });

  it('posix: an already-exited child gets no signal', async () => {
    const killGroup = vi.fn();
    const child = fakeChild();
    child.exit();
    await killTreeWith(child, 1000, { platform: 'darwin', killGroup, taskkill: vi.fn() });
    expect(killGroup).not.toHaveBeenCalled();
  });

  it('posix: no SIGKILL after the exit once the group is empty; stragglers still get one', async () => {
    vi.useFakeTimers();
    for (const straggler of [false, true]) {
      const child = fakeChild();
      const sent: Array<NodeJS.Signals | 0> = [];
      const killGroup: KillOps['killGroup'] = (_pgid, sig) => {
        if (sig === 0 && !straggler) throw new Error('ESRCH');
        sent.push(sig);
        if (sig === 'SIGTERM') child.exit();
      };
      await killTreeWith(child, 1000, { platform: 'darwin', killGroup, taskkill: vi.fn() });
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent.filter((s) => s === 'SIGKILL')).toHaveLength(straggler ? 1 : 0);
    }
  });
});

describe('reapGroup', () => {
  afterEach(() => vi.useRealTimers());

  it('posix: SIGTERM to a live group, SIGKILL after the grace only if members remain; nothing to an empty group', async () => {
    vi.useFakeTimers();
    for (const survivors of [false, true]) {
      const child = fakeChild();
      child.exit();
      let members = true;
      const sent: Array<NodeJS.Signals | 0> = [];
      const killGroup: KillOps['killGroup'] = (_pgid, sig) => {
        if (sig === 0 && !members) throw new Error('ESRCH');
        sent.push(sig);
        if (sig === 'SIGTERM' && !survivors) members = false;
      };
      reapGroupWith(child, 1000, { platform: 'linux', killGroup, taskkill: vi.fn() });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent.filter((x) => x !== 0)).toEqual(survivors ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM']);
    }
    const empty = vi.fn((_p: number, sig: NodeJS.Signals | 0) => {
      if (sig === 0) throw new Error('ESRCH');
    });
    reapGroupWith(fakeChild(), 1000, { platform: 'linux', killGroup: empty, taskkill: vi.fn() });
    expect(empty.mock.calls.map((c) => c[1])).toEqual([0]);
  });

  it('win32: never signals (taskkill /T covers the tree only while the leader runs)', () => {
    const killGroup = vi.fn();
    const taskkill = vi.fn();
    reapGroupWith(fakeChild(), 1000, { platform: 'win32', killGroup, taskkill });
    expect(killGroup).not.toHaveBeenCalled();
    expect(taskkill).not.toHaveBeenCalled();
  });
});

describe('spawnRunOptions', () => {
  const o = { cwd: '/w', env: { A: '1' } };
  it('a cmd.exe command line is passed verbatim on Windows; nothing else is', () => {
    const line = { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '""C:\\a b\\x.cmd" "app-server""'] };
    expect(spawnRunOptions(line, o, 'win32')).toMatchObject({ windowsVerbatimArguments: true, detached: false, shell: false, windowsHide: true, env: { A: '1' } });
    expect(spawnRunOptions({ file: 'C:\\x.exe', args: ['a'] }, o, 'win32')).not.toHaveProperty('windowsVerbatimArguments');
    expect(spawnRunOptions(line, o, 'linux')).not.toHaveProperty('windowsVerbatimArguments');
    expect(spawnRunOptions({ file: '/bin/x', args: [] }, o, 'linux')).toMatchObject({ detached: true });
  });
});

describe('STOP_WAIT_MS', () => {
  it('covers SIGTERM after the grace, SIGKILL after another grace, and 1 s for the exit', () => {
    expect(STOP_WAIT_MS).toBe(2 * KILL_GRACE_MS + 1_000);
    expect(STOP_WAIT_MS).toBe(7_000);
  });
});
