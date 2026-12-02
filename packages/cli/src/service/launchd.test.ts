import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LAUNCHD_LABEL, launchdPlist, launchdService, parsePlist, plistPath } from './launchd.js';
import { instanceId } from './spec.js';
import { fakeLaunchctl, specFor } from './test-helpers.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'uncage-launchd-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The user's own home: no UNCAGE_HOME, so the label is not suffixed. */
const svc = (exec: ReturnType<typeof fakeLaunchctl>['exec'], env: NodeJS.ProcessEnv = {}) =>
  launchdService({ platform: 'darwin', home, osHome: home, env, exec, uid: 501 });

describe('launchd', () => {
  it('launchd plist uses absolute node and bin paths', () => {
    const text = launchdPlist(specFor('/Users/me'));
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)![1]!;
    expect([...args.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])).toEqual([
      '/opt/node/bin/node',
      '/opt/node/lib/node_modules/@uncage/cli/dist/bin.js',
      'agent',
      '--foreground',
    ]);
    expect(text).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(text).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(parsePlist(text)).toEqual(specFor('/Users/me'));
    expect(parsePlist('<plist/>')).toBeNull();
    // Values are XML-escaped and read back exactly.
    const odd = specFor('/Users/a&b <c>', { env: { PATH: '/usr/bin', HOME: '/Users/a&b <c>', UNCAGE_HOME: "/tmp/it's" } });
    expect(parsePlist(launchdPlist(odd))).toEqual(odd);
    expect(() => launchdPlist(specFor('/Users/x\ny'))).toThrow(/line break/);
  });

  it('install bootstraps gui/<uid>, status reads the pid back, stop and start, uninstall twice', async () => {
    const lc = fakeLaunchctl();
    const s = svc(lc.exec);
    expect(await s.status()).toMatchObject({ installed: false, running: false, pid: null, unitPath: null });
    const r = await s.install(specFor(home));
    expect(r).toEqual({ unitPath: plistPath(home), change: 'installed', notes: [] });
    expect(lc.calls).toContainEqual(['launchctl', 'bootstrap', 'gui/501', plistPath(home)]);
    expect(await s.status()).toMatchObject({ kind: 'launchd', installed: true, running: true, pid: 4242, unitPath: plistPath(home), spec: specFor(home) });
    expect(await s.stop()).toBe(true);
    expect(await s.status()).toMatchObject({ installed: true, running: false, pid: null });
    expect(await s.start()).toBe(true);
    expect(await s.status()).toMatchObject({ running: true });
    expect(await s.uninstall()).toEqual({ removed: true });
    expect(lc.loaded.size).toBe(0);
    expect(await s.uninstall()).toEqual({ removed: false });
    expect(await s.start()).toBe(false);
    expect(await s.stop()).toBe(false);
  });

  it('install replaces a unit with stale paths', async () => {
    const lc = fakeLaunchctl();
    const s = svc(lc.exec);
    await s.install(specFor(home, { nodePath: '/old/node/bin/node' }));
    lc.calls.length = 0;
    // Same paths again: nothing rewritten, nothing restarted.
    expect((await s.install(specFor(home, { nodePath: '/old/node/bin/node' }))).change).toBe('unchanged');
    expect(lc.calls.filter((c) => c[1] === 'bootout' || c[1] === 'bootstrap')).toEqual([]);
    // Another Node: the plist is rewritten, the old agent booted out and the new one bootstrapped.
    const r = await s.install(specFor(home));
    expect(r.change).toBe('replaced');
    expect(parsePlist(await readFile(plistPath(home), 'utf8'))?.nodePath).toBe('/opt/node/bin/node');
    const order = lc.calls.map((c) => c[1]).filter((c) => c === 'bootout' || c === 'bootstrap');
    expect(order).toEqual(['bootout', 'bootstrap']);
    expect(await s.status()).toMatchObject({ running: true });
  });

  it('a custom UNCAGE_HOME gets a suffixed label, never the user own dev.uncage.agent', async () => {
    const lc = fakeLaunchctl();
    const env = { UNCAGE_HOME: home };
    const id = instanceId(env, '/Users/someone-else')!;
    const s = launchdService({ platform: 'darwin', home, osHome: '/Users/someone-else', env, exec: lc.exec, uid: 501 });
    expect(s.name).toBe(`dev.uncage.agent.${id}`);
    const r = await s.install(specFor(home));
    expect(r.unitPath).toBe(posix.join(home, 'Library', 'LaunchAgents', `dev.uncage.agent.${id}.plist`));
    expect([...lc.loaded]).toEqual([`gui/501/dev.uncage.agent.${id}`]);
    expect(await readFile(r.unitPath, 'utf8')).toContain(`<string>dev.uncage.agent.${id}</string>`);
    await s.uninstall();
  });

  it('status of a plist that is not loaded says so', async () => {
    const lc = fakeLaunchctl();
    const s = svc(lc.exec);
    await s.install(specFor(home));
    lc.loaded.clear();
    expect(await s.status()).toMatchObject({ installed: true, running: false, detail: 'not loaded (run: uncage service start)' });
    await writeFile(plistPath(home), 'not a plist');
    expect((await s.status()).spec).toBeNull();
  });
});
