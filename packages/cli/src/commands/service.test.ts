import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePlist } from '../service/launchd.js';
import { instanceId } from '../service/spec.js';
import { fakeLaunchctl } from '../service/test-helpers.js';
import { captureIo } from '../test-site.js';
import { serviceCommand, type ServiceCommandDeps } from './service.js';

let home: string;
let osHome: string;
let entry: string;
beforeEach(async () => {
  home = realpathSync.native(await mkdtemp(join(tmpdir(), 'uncage-svc-')));
  osHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'uncage-svc-os-')));
  entry = join(home, 'bin.js');
  await writeFile(entry, '');
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(osHome, { recursive: true, force: true });
});

function deps(lc: ReturnType<typeof fakeLaunchctl>, o: Partial<ServiceCommandDeps> = {}): ServiceCommandDeps {
  const handler = { registered: false, removed: 0 };
  return {
    env: { UNCAGE_HOME: home, PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-secret' },
    platform: 'darwin',
    exec: lc.exec,
    osHome,
    uid: 501,
    execPath: process.execPath,
    argv1: entry,
    waitMs: 0,
    installWaitMs: 0,
    lockHolder: async () => (lc.loaded.size > 0 ? 4242 : null),
    urlHandler: {
      register: async () => ((handler.registered = true), { registered: true, scheme: 'uncage-x', location: '/app', notes: [] }),
      unregister: async () => {
        const removed = handler.registered;
        handler.registered = false;
        return { removed };
      },
    },
    ...o,
  };
}

async function run(d: ServiceCommandDeps, ...args: string[]) {
  const io = captureIo();
  const code = await serviceCommand(d).run(args, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('uncage service', () => {
  it('install pins this Node and the CLI entry, status reports pid and unit, uninstall twice exits 0', async () => {
    const lc = fakeLaunchctl();
    const d = deps(lc);
    const label = `dev.uncage.agent.${instanceId({ UNCAGE_HOME: home }, osHome)}`;
    const unit = posix.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const inst = await run(d, 'install', '--json');
    expect(inst.code).toBe(0);
    expect(JSON.parse(inst.out)).toMatchObject({ action: 'install', change: 'installed', unitPath: unit, running: true, pid: 4242, urlHandler: { registered: true } });
    const spec = parsePlist(await readFile(unit, 'utf8'))!;
    expect(spec.nodePath).toBe(realpathSync.native(process.execPath));
    expect(spec.cliEntry).toBe(entry);
    expect(spec.args).toEqual(['agent', '--foreground']);
    expect(spec.env).toEqual({ PATH: expect.any(String), HOME: osHome, UNCAGE_HOME: home });
    expect(await readFile(unit, 'utf8')).not.toContain('sk-secret');

    const st = await run(d, 'status');
    expect(st.out).toContain('The background agent is installed (launchd) and running (pid 4242).');
    expect(st.out).toContain(`Unit: ${unit}`);
    expect(JSON.parse((await run(d, 'status', '--json')).out)).toMatchObject({ kind: 'launchd', installed: true, running: true, pid: 4242, unitPath: unit });

    expect((await run(d, 'stop')).out).toContain('Stopped the background agent.');
    expect(JSON.parse((await run(d, 'status', '--json')).out)).toMatchObject({ installed: true, running: false });
    expect((await run(d, 'start')).out).toBe('Started the background agent (pid 4242).');
    expect((await run(d, 'restart')).out).toBe('Restarted the background agent (pid 4242).');

    const un = await run(d, 'uninstall');
    expect(un.code).toBe(0);
    expect(un.out).toContain('Stopped and removed the background agent.');
    expect(un.out).toContain('Removed the uncage:// link handler.');
    const again = await run(d, 'uninstall', '--json');
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out)).toEqual({ action: 'uninstall', removed: false, urlHandlerRemoved: false });
    expect((await run(d, 'status')).out).toBe('The background agent is not installed. Install it with: uncage service install');
    await expect(run(d, 'start')).rejects.toMatchObject({ code: 'service_not_installed' });
  });

  it('install replaces a unit with stale paths and says so', async () => {
    const lc = fakeLaunchctl();
    const old = join(home, 'old.js');
    await writeFile(old, '');
    await run(deps(lc, { argv1: old }), 'install');
    expect((await run(deps(lc, { argv1: old }), 'install')).out).toContain('already installed with these paths');
    const r = await run(deps(lc), 'install');
    expect(r.out).toContain("Replaced the background agent's unit (its paths differed) and restarted it");
    expect(lc.loaded.size).toBe(1);
  });

  it('Linux without a user systemd: install explains how to run the agent instead', async () => {
    const d = deps(fakeLaunchctl(), {
      platform: 'linux',
      exec: async () => {
        throw new Error('Failed to connect to bus');
      },
    });
    await expect(run(d, 'install')).rejects.toMatchObject({ code: 'no_service_manager', message: expect.stringContaining('uncage agent --foreground') });
    expect((await run(d, 'uninstall')).code).toBe(0);
  });

  it('install exits non-zero with the logs folder when the agent does not start', async () => {
    const lc = fakeLaunchctl();
    const r = await run(deps(lc, { lockHolder: async () => null }), 'install', '--json');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ action: 'install', change: 'installed', running: false, pid: null, logsDir: posix.join(home, '.uncage', 'logs') });
    expect(r.err).toContain(`did not start within 0 s. See the logs in ${posix.join(home, '.uncage', 'logs')}`);
    await run(deps(lc), 'uninstall');
    // An agent started outside the service holds the lock (pid 999, not the service's 4242).
    const other = await run(deps(fakeLaunchctl(), { lockHolder: async () => 999 }), 'install');
    expect(other.code).toBe(0); // an agent outside the service holds the lock: noted, not a failure
    expect(other.out).toContain('An agent already runs outside the service (pid 999)');
  });

  it('a link handler the OS refuses is a note; the service stays installed', async () => {
    const lc = fakeLaunchctl();
    const r = await run(
      deps(lc, {
        urlHandler: {
          register: async () => {
            throw new Error('lsregister: permission denied');
          },
          unregister: async () => ({ removed: false }),
        },
      }),
      'install',
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('The uncage:// link handler was not registered: lsregister: permission denied');
    expect(lc.loaded.size).toBe(1);
  });

  it('refuses unknown actions', async () => {
    await expect(run(deps(fakeLaunchctl()), 'enable')).rejects.toMatchObject({ code: 'usage' });
    await expect(run(deps(fakeLaunchctl()))).rejects.toMatchObject({ code: 'usage' });
  });
});
