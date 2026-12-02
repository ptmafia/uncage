import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { ExecFn } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serviceSpec } from './spec.js';
import { parseSystemdUnit, systemdService, systemdUnit, systemdUnitPath } from './systemd.js';
import { specFor } from './test-helpers.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'uncage-systemd-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A fake `systemctl --user`: enabled units are active with MainPID 777. */
function fakeSystemctl() {
  const active = new Set<string>();
  const calls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'loginctl') return { stdout: 'Linger=no\n', stderr: '' };
    const [, cmd, ...rest] = args;
    const unit = rest[rest.length - 1]!;
    if (cmd === 'enable' || cmd === 'start' || cmd === 'restart') active.add(unit);
    if (cmd === 'disable' || cmd === 'stop') active.delete(unit);
    if (cmd === 'show') {
      const u = rest[0]!;
      return { stdout: active.has(u) ? 'ActiveState=active\nMainPID=777\n' : 'ActiveState=inactive\nMainPID=0\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  return { exec, calls, active };
}

describe('systemd', () => {
  it('systemd unit has Restart=on-failure and no secrets in Environment', async () => {
    const node = process.execPath;
    const spec = await serviceSpec({
      home,
      execPath: node,
      argv1: node,
      platform: 'linux',
      osHome: '/home/me',
      env: { PATH: '/usr/bin:/bin', UNCAGE_HOME: home, ANTHROPIC_API_KEY: 'sk-secret', OPENAI_API_KEY: 'sk-other', GITHUB_TOKEN: 'ghp_x', AWS_SECRET_ACCESS_KEY: 'aws' },
    });
    const unit = systemdUnit(spec);
    expect(unit).toMatch(/^Restart=on-failure$/m);
    expect(unit).toMatch(/^WantedBy=default\.target$/m);
    const env = /^Environment=(.*)$/m.exec(unit)![1]!;
    expect(env).not.toMatch(/sk-secret|sk-other|ghp_x|aws|API_KEY|TOKEN/);
    expect(Object.keys(parseSystemdUnit(unit)!.env)).toEqual(['PATH', 'HOME', 'UNCAGE_HOME']);
    expect(parseSystemdUnit(unit)!.env).toMatchObject({ HOME: '/home/me', UNCAGE_HOME: home });
    expect(/^ExecStart=(.*)$/m.exec(unit)![1]).toBe(`${JSON.stringify(spec.nodePath)} ${JSON.stringify(spec.cliEntry)} "agent" "--foreground"`);
    // Without UNCAGE_HOME there is no UNCAGE_HOME line at all.
    const own = await serviceSpec({ home, execPath: node, argv1: node, platform: 'linux', osHome: home, env: { PATH: '/usr/bin' } });
    expect(Object.keys(own.env)).toEqual(['PATH', 'HOME']);
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/systemd-analyze'))(
    'the generated user unit passes systemd-analyze verify',
    async () => {
      const node = process.execPath;
      const spec = await serviceSpec({
        home, execPath: node, argv1: node, platform: 'linux', osHome: home, env: { PATH: '/usr/bin:/bin' },
      });
      const unit = join(home, 'uncage-agent.service');
      await writeFile(unit, systemdUnit(spec));
      expect(() => execFileSync('/usr/bin/systemd-analyze', ['--user', 'verify', unit], {
        env: { ...process.env, XDG_RUNTIME_DIR: home },
      })).not.toThrow();
    },
  );

  it('round-trips specifiers, quotes and dollars', () => {
    const odd = specFor('/home/a b', { nodePath: '/opt/50%/node', cliEntry: '/opt/$HOME/"x"/bin.js', env: { PATH: '/a:/b', HOME: '/home/a b' } });
    const unit = systemdUnit(odd);
    expect(unit).toContain('"/opt/50%%/node"');
    expect(unit).toContain('$$HOME');
    expect(parseSystemdUnit(unit)).toEqual(odd);
  });

  it('install, status with the main pid, replace with stale paths, uninstall twice', async () => {
    const sc = fakeSystemctl();
    const s = systemdService({ platform: 'linux', home, osHome: home, env: {}, exec: sc.exec, username: 'me' });
    const path = systemdUnitPath(home, {});
    expect(path).toBe(posix.join(home, '.config', 'systemd', 'user', 'uncage-agent.service'));
    const r = await s.install(specFor(home, { nodePath: '/old/node' }));
    expect(r.change).toBe('installed');
    expect(r.notes).toEqual(['The agent stops when you log out. To keep it running: loginctl enable-linger me']);
    expect(sc.calls).toContainEqual(['systemctl', '--user', 'enable', '--now', 'uncage-agent.service']);
    expect(await s.status()).toMatchObject({ installed: true, running: true, pid: 777, unitPath: path });
    sc.calls.length = 0;
    expect((await s.install(specFor(home))).change).toBe('replaced');
    expect(parseSystemdUnit(await readFile(path, 'utf8'))?.nodePath).toBe('/opt/node/bin/node');
    expect(sc.calls.map((c) => c[2])).toEqual(expect.arrayContaining(['daemon-reload', 'enable', 'restart']));
    expect(await s.stop()).toBe(true);
    expect(await s.status()).toMatchObject({ running: false, pid: null, detail: 'inactive' });
    expect(await s.uninstall()).toEqual({ removed: true });
    expect(await s.uninstall()).toEqual({ removed: false });
  });
});
