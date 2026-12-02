import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { reexecDaemon } from './agent-daemon.js';
import { runLauncher, serviceLauncherFiles } from './launcher.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'uncage-launcher-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

class Exited extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}
const exit = (code: number): never => {
  throw new Exited(code);
};

/** A child that records its environment's names, prints a line, and exits with `code`. */
async function script(code: number | string): Promise<string> {
  const file = join(home, 'child.cjs');
  await writeFile(
    file,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(home, 'env.json'))}, JSON.stringify(Object.keys(process.env)));
console.log('agent says hello');
process.exit(${typeof code === 'number' ? code : code});\n`,
  );
  return file;
}

describe('Windows launcher (no process.execve)', () => {
  it('win32 uses the launcher even when Node exposes an unsupported execve stub', async () => {
    const child = await script(7);
    const env = { PATH: process.env.PATH, HOME: home, UNCAGE_HOME: home, GITHUB_TOKEN: 'ghp-secret', AWS_SECRET_ACCESS_KEY: 'aws-secret' };
    const execve = vi.fn((): never => { throw new Error('process.execve is unavailable on Windows'); });
    await expect(
      reexecDaemon({ home, config: await loadConfig(home), execve, platform: 'win32', env, execArgv: [], argv: [process.execPath, child], exit }),
    ).rejects.toMatchObject({ code: 7 });
    expect(execve).not.toHaveBeenCalled();
    const names = JSON.parse(await readFile(join(home, 'env.json'), 'utf8')) as string[];
    expect(names).not.toContain('GITHUB_TOKEN');
    expect(names).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(names).toContain('UNCAGE_MINIMAL_ENV');
    expect(names).toContain('UNCAGE_HOME');
    expect(names).toContain('PATH');
  });

  it('macOS and Linux without execve still refuse to start (the waiting parent would keep the env)', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      await expect(
        reexecDaemon({ home, config: await loadConfig(home), execve: null, platform, env: { PATH: '/bin' }, argv: [process.execPath, 'x'], exit }),
      ).rejects.toMatchObject({ code: 'node_too_old' });
    }
  });

  it('the child (marker set) does not launch again', async () => {
    const r = await reexecDaemon({ home, config: await loadConfig(home), execve: null, platform: 'win32', env: { UNCAGE_MINIMAL_ENV: '1' }, exit });
    expect(r).toBe('already-minimal');
  });

  it('under the service: output goes to the agent log, a crash is restarted, the pid file is removed', async () => {
    const counter = join(home, 'runs');
    const child = await script(`(() => { const n = fs.existsSync(${JSON.stringify(counter)}) ? 2 : 1; fs.writeFileSync(${JSON.stringify(counter)}, 'x'); return n === 1 ? 3 : 0; })()`);
    const files = serviceLauncherFiles(home);
    await expect(
      reexecDaemon({
        home,
        config: await loadConfig(home),
        execve: null,
        platform: 'win32',
        service: true,
        restartDelayMs: 10,
        env: { PATH: process.env.PATH, HOME: home },
        execArgv: [],
        argv: [process.execPath, child],
        exit,
      }),
    ).rejects.toMatchObject({ code: 0 });
    const log = await readFile(files.logFile, 'utf8');
    expect(log.match(/agent says hello/g)).toHaveLength(2);
    expect(log).toContain('launcher: the agent exited with code 3; starting it again in 0 s');
    expect(existsSync(files.pidFile)).toBe(false);
  });

  it('forwards a signal to the child and stops restarting', async () => {
    const signal = process.platform === 'win32' ? 'SIGTERM' : 'SIGUSR2';
    const ready = join(home, 'ready');
    const file = join(home, 'wait.cjs');
    await writeFile(
      file,
      `process.on(${JSON.stringify(signal)}, () => process.exit(5));
require('node:fs').writeFileSync(${JSON.stringify(ready)}, '1');
setInterval(() => {}, 1000);\n`,
    );
    const files = serviceLauncherFiles(home);
    const done = runLauncher({ execPath: process.execPath, args: [file], env: { PATH: process.env.PATH ?? '' }, service: { ...files, restartDelayMs: 10 }, signals: [signal] });
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
    expect(await readFile(files.pidFile, 'utf8')).toBe(String(process.pid));
    process.emit(signal, signal);
    const code = await done;
    if (process.platform === 'win32') expect(code).not.toBe(0);
    else expect(code).toBe(5);
    expect(existsSync(files.pidFile)).toBe(false);
  });
});
