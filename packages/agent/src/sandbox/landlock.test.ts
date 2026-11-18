import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LANDLOCK_DEVICES, LANDRUN_ENV_SCRIPT, landrunArgs, landrunWrap } from './landlock.js';
import type { SandboxPlan } from './plan.js';

const HOME = '/home/u';
const plan = (over: Partial<SandboxPlan> = {}): SandboxPlan => ({
  home: HOME,
  readWrite: [`${HOME}/Uncage/a.test`, `${HOME}/.uncage/sites/a.test/runs/r1`],
  readOnly: ['/usr', '/etc', '/proc', `${HOME}/.local/share/claude`],
  denyUnder: [`${HOME}/.uncage`, `${HOME}/Uncage`, `${HOME}/.ssh`],
  proxyPort: 40000,
  proxySocket: null,
  allowLoopbackPorts: [41000],
  ...over,
});

/** The values that follow each `flag` in `args`. */
const values = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));

describe('landrunArgs', () => {
  it('args list ro/rw and only the proxy port', () => {
    const args = landrunArgs(plan());
    // Read-only (with exec: toolchains and runtimes run from there) and read-write, one path per flag.
    expect(values(args, '--rox')).toEqual(['/usr', '/etc', '/proc', `${HOME}/.local/share/claude`, ...LANDLOCK_DEVICES.readOnly]);
    expect(values(args, '--rwx')).toEqual(plan().readWrite);
    expect(values(args, '--rw')).toEqual([...LANDLOCK_DEVICES.readWrite]);
    // TCP connect: the proxy's port and the run's loopback ports, nothing else; never bind, never unrestricted.
    expect(values(args, '--connect-tcp')).toEqual(['40000,41000']);
    expect(args.join(' ')).not.toMatch(/--bind-tcp|--unrestricted|--add-exec|--ldd|--unix/);
    expect(args.some((a) => a.includes('='))).toBe(false);
    // Never --best-effort: it silently drops rules the kernel cannot enforce (pathname Unix sockets
    // below ABI 9, review C1); landrun then refuses to start instead.
    expect(args).not.toContain('--best-effort');
    expect(args.at(-1)).toBe('--');
    // The home and the denied trees are never listed (Landlock cannot deny inside an allowed tree).
    for (const p of [...values(args, '--rox'), ...values(args, '--rwx')]) {
      expect(HOME.startsWith(`${p}/`) || p === HOME).toBe(false);
    }
  });

  it('no proxy: no network rule at all; a comma in a path or env name is refused', () => {
    expect(landrunArgs(plan({ proxyPort: null }))).not.toContain('--connect-tcp');
    // landrun splits flag values on commas: such a path would grant something else.
    expect(() => landrunArgs(plan({ readOnly: ['/usr,/home/u'] }))).toThrow(/comma/);
    expect(() => landrunArgs(plan({ readWrite: ['rel'] }))).toThrow(/absolute/);
  });

  it('wrap runs the command under landrun', () => {
    const spec = landrunWrap(plan(), { landrun: '/usr/local/bin/landrun' })({ file: '/usr/bin/node', args: ['x.js'] });
    expect(spec.file).toBe('/bin/sh');
    expect(spec.args).toEqual(['-c', LANDRUN_ENV_SCRIPT, 'uncage-landrun', '/usr/local/bin/landrun', ...landrunArgs(plan()), '/usr/bin/node', 'x.js']);
  });

  it.skipIf(process.platform === 'win32')('the wrap passes every variable to landrun by name, never by value', async () => {
    // `echo` stands in for landrun: it prints the arguments it was given.
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', LANDRUN_ENV_SCRIPT, 'uncage-landrun', '/bin/echo', '--rox', '/usr', '--', 'cmd'], {
      // No PATH: the script needs no external program (review M7).
      env: { SECRET_TOKEN: 'v1', MULTI: 'a\nexport FAKE=x', 'ODD-NAME': 'v2' },
    });
    const words = stdout.trim().split(' ');
    const names = words.flatMap((w, i) => (w === '--env' ? [words[i + 1]] : []));
    expect(names).toEqual(expect.arrayContaining(['SECRET_TOKEN', 'MULTI']));
    expect(names).not.toContain('ODD-NAME');
    expect(stdout).not.toMatch(/v1|v2/);
    expect(words.slice(-4)).toEqual(['--rox', '/usr', '--', 'cmd']);
  });
});
